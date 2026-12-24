/**
 * "Client" wraps "ws" or a browser-implemented "WebSocket" library
 * according to the environment providing JSON RPC 2.0 support on top.
 * @module Client
 */

"use strict"

import NodeWebSocket from "ws"
import { EventEmitter } from "eventemitter3"
import {
    ICommonWebSocket,
    IWSClientAdditionalOptions,
    NodeWebSocketType,
    ICommonWebSocketFactory,
} from "./client/client.types.js"

import { DataPack, DefaultDataPack, WebSocketData } from "./utils.js"

interface IQueueElement {
  promise: [
    Parameters<ConstructorParameters<typeof Promise>[0]>[0],
    Parameters<ConstructorParameters<typeof Promise>[0]>[1]
  ];
  timeout?: ReturnType<typeof setTimeout>;
}

export interface IQueue {
  [x: number | string]: IQueueElement;
}

export interface IWSRequestParams {
  [x: string]: any;
  [x: number]: any;
}

type ClientRPCHandler = (params: IWSRequestParams) => unknown | Promise<unknown>

export class CommonClient extends EventEmitter
{
    private address: string
    private rpc_id: number | string
    private queue: IQueue
    private options: IWSClientAdditionalOptions & NodeWebSocket.ClientOptions
    private autoconnect: boolean
    private ready: boolean
    private reconnect: boolean
    private reconnect_timer_id: NodeJS.Timeout
    private closing = false
    private reconnect_interval: number
    private max_reconnects: number
    private rest_options: IWSClientAdditionalOptions &
    NodeWebSocket.ClientOptions
    private current_reconnects: number
    private generate_request_id: (
    method: string,
    params: object | Array<any>
  ) => number | string
    private socket: ICommonWebSocket
    private webSocketFactory: ICommonWebSocketFactory
    private dataPack: DataPack<object, WebSocketData>
    private rpcMethods = new Map<string, ClientRPCHandler>()

    /**
   * Instantiate a Client class.
   * @constructor
   * @param {webSocketFactory} webSocketFactory - factory method for WebSocket
   * @param {String} address - url to a websocket server
   * @param {Object} options - ws options object with reconnect parameters
   * @param {Function} generate_request_id - custom generation request Id
   * @param {DataPack} dataPack - data pack contains encoder and decoder
   * @return {CommonClient}
   */
    constructor(
        webSocketFactory: ICommonWebSocketFactory,
        address = "ws://localhost:8080",
        {
            autoconnect = true,
            reconnect = true,
            reconnect_interval = 1000,
            max_reconnects = 5,
            ...rest_options
        } = {},
        generate_request_id?: (
      method: string,
      params: object | Array<any>
    ) => number | string,
        dataPack?: DataPack<object, WebSocketData>
    )
    {
        super()

        this.webSocketFactory = webSocketFactory

        this.queue = Object.create(null)
        this.rpc_id = 0

        this.address = address
        this.autoconnect = autoconnect
        this.ready = false
        this.reconnect = reconnect
        this.reconnect_timer_id = undefined
        this.reconnect_interval = reconnect_interval
        this.max_reconnects = max_reconnects
        this.rest_options = rest_options
        this.current_reconnects = 0
        this.generate_request_id = generate_request_id || (() => typeof this.rpc_id === "number"
            ? ++this.rpc_id
            : Number(this.rpc_id) + 1)

        if (!dataPack) this.dataPack = new DefaultDataPack()
        else this.dataPack = dataPack

        if (this.autoconnect)
            this._connect(this.address, {
                autoconnect: this.autoconnect,
                reconnect: this.reconnect,
                reconnect_interval: this.reconnect_interval,
                max_reconnects: this.max_reconnects,
                ...this.rest_options,
            })
    }

    /**
   * Connects to a defined server if not connected already.
   * @method
   * @return {Undefined}
   */
    connect()
    {
        if (this.socket) return

        this._connect(this.address, {
            autoconnect: this.autoconnect,
            reconnect: this.reconnect,
            reconnect_interval: this.reconnect_interval,
            max_reconnects: this.max_reconnects,
            ...this.rest_options,
        })
    }

    /** Registers a handler for requests from the server. */
    register(method: string, handler: ClientRPCHandler)
    {
        this.rpcMethods.set(method, handler)
    }

    private async _replyToServer(
        socket: ICommonWebSocket,
        request: { id: string | number | null; method: string; params?: IWSRequestParams }
    )
    {
        const { id, method, params } = request
        const handler = this.rpcMethods.get(method)
        let response: object

        if (!handler)
            response = { error: { code: -32601, message: "Method not found" } }
        else
        {
            try
            {
                response = { result: (await handler(params)) ?? null }
            }
            catch
            {
                response = { error: { code: -32603, message: "Internal error" } }
            }
        }

        if (socket !== this.socket || !this.ready || this.closing) return

        const reportError = (error?: Error) =>
        {
            if (error) this.emit("error", error)
        }

        let encoded: WebSocketData
        try
        {
            encoded = this.dataPack.encode({ jsonrpc: "2.0", id, ...response })
        }
        catch
        {
            try
            {
                encoded = this.dataPack.encode({
                    jsonrpc: "2.0",
                    id,
                    error: { code: -32603, message: "Internal error" },
                })
            }
            catch (error)
            {
                reportError(error)
                return
            }
        }

        try
        {
            socket.send(encoded, reportError)
        }
        catch (error)
        {
            reportError(error)
        }
    }

    /**
   * Calls a registered RPC method on server.
   * @method
   * @param {String} method - RPC method name
   * @param {Object|Array} params - optional method parameters
   * @param {Number} timeout - RPC reply timeout value
   * @param {Object} ws_opts - options passed to ws
   * @return {Promise}
   */
    call(
        method: string,
        params?: IWSRequestParams,
        timeout?: number,
        ws_opts?: Parameters<NodeWebSocketType["send"]>[1]
    )
    {
        if (!ws_opts && "object" === typeof timeout)
        {
            ws_opts = timeout
            timeout = null
        }

        return new Promise((resolve, reject) =>
        {
            if (!this.ready) return reject(new Error("socket not ready"))

            const rpc_id = this.generate_request_id(method, params)

            const message = {
                jsonrpc: "2.0",
                method: method,
                params: params || undefined,
                id: rpc_id,
            }

            const encodedMessage = this.dataPack.encode(message)
            const pending: IQueueElement = { promise: [resolve, reject] }
            this.queue[rpc_id] = pending

            if (timeout)
            {
                pending.timeout = setTimeout(() =>
                {
                    delete this.queue[rpc_id]
                    reject(new Error("reply timeout"))
                }, timeout)
            }

            const rejectSend = (error: unknown) =>
            {
                if (this.queue[rpc_id] !== pending) return

                clearTimeout(pending.timeout)
                delete this.queue[rpc_id]
                reject(error)
            }

            try
            {
                this.socket.send(encodedMessage, ws_opts, (error) =>
                {
                    if (error) rejectSend(error)
                })
            }
            catch (error)
            {
                rejectSend(error)
            }
        })
    }

    /**
   * Logins with the other side of the connection.
   * @method
   * @param {Object} params - Login credentials object
   * @return {Promise}
   */
    async login(params: IWSRequestParams)
    {
        const resp = await this.call("rpc.login", params)

        if (!resp) throw new Error("authentication failed")

        return resp
    }

    /**
   * Fetches a list of client's methods registered on server.
   * @method
   * @return {Array}
   */
    async listMethods()
    {
        return await this.call("__listMethods")
    }

    /**
   * Sends a JSON-RPC 2.0 notification to server.
   * @method
   * @param {String} method - RPC method name
   * @param {Object} params - optional method parameters
   * @return {Promise}
   */
    notify(method: string, params?: IWSRequestParams)
    {
        return new Promise<void>((resolve, reject) =>
        {
            if (!this.ready) return reject(new Error("socket not ready"))

            const message = {
                jsonrpc: "2.0",
                method: method,
                params,
            }

            this.socket.send(this.dataPack.encode(message), (error) =>
            {
                if (error) return reject(error)

                resolve()
            })
        })
    }

    /**
   * Subscribes for a defined event.
   * @method
   * @param {String|Array} event - event name
   * @return {Undefined}
   * @throws {Error}
   */
    async subscribe(event: string | Array<string>)
    {
        const result = await this.call(
            "rpc.on",
            typeof event === "string" ? [event] : event
        )

        const status = typeof event === "string" ? (result as IWSRequestParams)[event] : "ok"

        if (status !== "ok")
            throw new Error(
                "Failed subscribing to an event '" + event + "' with: " + status
            )

        return result
    }

    /**
   * Unsubscribes from a defined event.
   * @method
   * @param {String|Array} event - event name
   * @return {Undefined}
   * @throws {Error}
   */
    async unsubscribe(event: string | Array<string>)
    {
        const result = await this.call(
            "rpc.off",
            typeof event === "string" ? [event] : event
        )

        const status = typeof event === "string" ? (result as IWSRequestParams)[event] : "ok"

        if (status !== "ok")
            throw new Error(
                "Failed unsubscribing from an event '" + event + "' with: " + status
            )

        return result
    }

    /**
   * Closes a WebSocket connection gracefully.
   * @method
   * @param {Number} code - socket close code
   * @param {String} data - optional data to be sent before closing
   * @return {Undefined}
   */
    close(code?: number, data?: string)
    {
        if (this.socket)
        {
            const wasClosing = this.closing
            this.closing = true

            try
            {
                this.socket.close(code || 1000, data)
            }
            catch (error)
            {
                this.closing = wasClosing
                throw error
            }
        }

        clearTimeout(this.reconnect_timer_id)
        this.reconnect_timer_id = undefined
    }

    /**
   * Enable / disable automatic reconnection.
   * @method
   * @param {Boolean} reconnect - enable / disable reconnection
   * @return {Undefined}
   */
    setAutoReconnect(reconnect: boolean)
    {
        this.reconnect = reconnect

        if (!reconnect)
        {
            clearTimeout(this.reconnect_timer_id)
            this.reconnect_timer_id = undefined
        }
    }

    /**
   * Set the interval between reconnection attempts.
   * @method
   * @param {Number} interval - reconnection interval in milliseconds
   * @return {Undefined}
   */
    setReconnectInterval(interval: number)
    {
        this.reconnect_interval = interval
    }

    /**
   * Set the maximum number of reconnection attempts.
   * @method
   * @param {Number} max_reconnects - maximum reconnection attempts
   * @return {Undefined}
   */
    setMaxReconnects(max_reconnects: number)
    {
        this.max_reconnects = max_reconnects
    }

    /**
   * Get the current number of reconnection attempts made.
   * @method
   * @return {Number} current reconnection attempts
   */
    getCurrentReconnects()
    {
        return this.current_reconnects
    }

    /**
   * Get the maximum number of reconnection attempts.
   * @method
   * @return {Number} maximum reconnection attempts
   */
    getMaxReconnects()
    {
        return this.max_reconnects
    }

    /**
   * Check if the client is currently attempting to reconnect.
   * @method
   * @return {Boolean} true if reconnection is in progress
   */
    isReconnecting()
    {
        return this.reconnect_timer_id !== undefined
    }

    /**
   * Check if the client will attempt to reconnect on the next close event.
   * @method
   * @return {Boolean} true if reconnection will be attempted
   */
    willReconnect()
    {
        return !this.closing && this.reconnect &&
            (this.max_reconnects === 0 || this.current_reconnects < this.max_reconnects)
    }

    /**
   * Connection/Message handler.
   * @method
   * @private
   * @param {String} address - WebSocket API address
   * @param {Object} options - ws options object
   * @return {Undefined}
   */
    private _connect(
        address: string,
        options: IWSClientAdditionalOptions & NodeWebSocket.ClientOptions
    )
    {
        clearTimeout(this.reconnect_timer_id)
        this.reconnect_timer_id = undefined
        this.closing = false
        this.socket = this.webSocketFactory(address, options)

        this.socket.addEventListener("open", () =>
        {
            this.ready = true
            this.emit("open")
            this.current_reconnects = 0
        })

        this.socket.addEventListener("message", ({ data: message }) =>
        {
            try
            {
                message = this.dataPack.decode(message)

                if (typeof message !== "object" || message === null ||
                    Array.isArray(message))
                    return

                if (message.jsonrpc === "2.0" && typeof message.method === "string" &&
                    (typeof message.id === "string" || typeof message.id === "number" ||
                        message.id === null))
                    return this._replyToServer(this.socket, message)

                // check if any listeners are attached and forward event
                if (typeof message.notification === "string" && message.notification &&
                    this.listeners(message.notification).length)
                {
                    const params = typeof message.params === "object" && message.params !== null
                        ? message.params
                        : []

                    if (!Object.keys(params).length)
                        return this.emit(message.notification)

                    const args = [message.notification]

                    if (Array.isArray(params))
                        // using for-loop instead of unshift/spread because performance is better
                        for (let i = 0; i < params.length; i++)
                            args.push(params[i])
                    else
                        args.push(params)

                    // run as microtask so that pending queue messages are resolved first
                    return Promise.resolve().then(() =>
                    {
                        this.emit.apply(this, args)
                    })
                }

                if (typeof message.id !== "string" && typeof message.id !== "number")
                    return

                const pending = this.queue[message.id]

                if (!pending)
                {
                    // general JSON RPC 2.0 events
                    if (typeof message.method === "string" && message.method)
                    {
                        // run as microtask so that pending queue messages are resolved first
                        return Promise.resolve().then(() =>
                        {
                            this.emit(message.method, message?.params)
                        })
                    }

                    return
                }

                // reject early since server's response is invalid
                if (("error" in message) === ("result" in message))
                {
                    if (pending.timeout)
                        clearTimeout(pending.timeout)

                    pending.promise[1](
                        new Error(
                            "Server response malformed. Response must include either \"result\"" +
                  " or \"error\", but not both."
                        )
                    )

                    delete this.queue[message.id]
                    return
                }

                if (pending.timeout)
                    clearTimeout(pending.timeout)

                if (message.error) pending.promise[1](message.error)
                else pending.promise[0](message.result)

                delete this.queue[message.id]
            }
            catch
            {
                return
            }
        })

        this.socket.addEventListener("error", (error) => this.emit("error", error))

        this.socket.addEventListener("close", ({ code, reason }) =>
        {
            if (this.ready)
            // Delay close event until internal state is updated
                setTimeout(() => this.emit("close", code, reason), 0)

            this.ready = false
            this.socket = undefined

            // replies can only arrive on the connection the calls were sent on
            const pending_calls = Object.values(this.queue)
            this.queue = {}

            for (const pending of pending_calls)
            {
                clearTimeout(pending.timeout)
                pending.promise[1](new Error("socket closed"))
            }

            const closing = this.closing
            this.closing = false
            if (closing || code === 1000) return

            if (
                this.reconnect &&
        (this.max_reconnects > this.current_reconnects ||
          this.max_reconnects === 0)
            )
            {
                this.current_reconnects++
                this.reconnect_timer_id = setTimeout(
                    () => this._connect(address, options),
                    this.reconnect_interval
                )
            }
            else if (this.reconnect && this.max_reconnects > 0 &&
                this.current_reconnects >= this.max_reconnects)
            {
                // Emit event when max reconnects reached, after close event
                setTimeout(() => this.emit("max_reconnects_reached", code, reason), 1)
            }
        })
    }
}
