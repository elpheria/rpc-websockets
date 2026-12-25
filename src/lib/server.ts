/**
 * "Server" wraps the "ws" library providing JSON RPC 2.0 support on top.
 * @module Server
 */

"use strict"

import { randomUUID } from "node:crypto"
import { EventEmitter } from "eventemitter3"
import url from "node:url"
import NodeWebSocket, { WebSocketServer } from "ws"

import type { IWSRequestParams } from "./client.js"
import { DataPack, DefaultDataPack, WebSocketData } from "./utils.js"

interface INamespaceEvent {
  [x: string]: {
    sockets: Array<string>;
    protected: boolean;
    forward: (...params: Array<any>) => void;
  };
}

interface IMethod {
  public: () => void;
  protected: () => void;
}

interface IEvent {
  public: () => void;
  protected: () => void;
}

interface IRPCError {
  code: number;
  message: string;
  data?: string;
}

interface IRPCMethodParams {
  [x: string]: any;
}

type RPCHandler = (params: IRPCMethodParams, socket_id: string) => unknown | Promise<unknown>

interface IRPCMethod {
  [x: string]: {
    fn: RPCHandler;
    protected: boolean;
  };
}

interface INamespace {
  [x: string]: {
    rpc_methods: IRPCMethod;
    clients: Map<string, IClientWebSocket>;
    events: INamespaceEvent;
  };
}

interface IClientWebSocket extends NodeWebSocket {
  _id: string;
  _authenticated: boolean;
}

interface IPendingClientCall {
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
}

interface IRPCResult {
  [x: string]: string;
}

export class Server extends EventEmitter
{
    private namespaces: INamespace
    private dataPack: DataPack<object, WebSocketData>
    /** Namespaces created only because a client connected to their path */
    private implicitNamespaces = new Set<string>()
    private clientCalls = new WeakMap<IClientWebSocket, Map<string, IPendingClientCall>>()
    wss: InstanceType<typeof WebSocketServer>

    /**
   * Instantiate a Server class.
   * @constructor
   * @param {Object} options - ws constructor's parameters with rpc
   * @param {DataPack} dataPack - data pack contains encoder and decoder
   * @return {Server} - returns a new Server instance
   */
    constructor(
        options: NodeWebSocket.ServerOptions,
        dataPack?: DataPack<object, WebSocketData>
    )
    {
        super()

        /**
     * Stores all connected sockets with a universally unique identifier
     * in the appropriate namespace.
     * Stores all rpc methods to specific namespaces. "/" by default.
     * Stores all events as keys and subscribed users in array as value
     * @private
     * @name namespaces
     * @param {Object} namespaces.rpc_methods
     * @param {Map} namespaces.clients
     * @param {Object} namespaces.events
     */
        this.namespaces = {}

        if (!dataPack) this.dataPack = new DefaultDataPack()
        else this.dataPack = dataPack

        this.wss = new WebSocketServer(options)

        this.wss.on("listening", () => this.emit("listening"))

        this.wss.on("connection", (socket: IClientWebSocket, request) =>
        {
            // propagate socket errors, also for connections that get refused below
            socket.on("error", (error) => this.emit("socket-error", socket, error))

            let u: url.UrlWithParsedQuery
            try
            {
                u = url.parse(request.url, true)
            }
            catch
            {
                socket.close(1008, "invalid request url")
                return
            }

            const ns = u.pathname

            if (u.query.socket_id) socket._id = u.query.socket_id as string
            else socket._id = randomUUID()

            // refuse a socket identifier that is already in use in this namespace
            if (this.namespaces[ns] && this.namespaces[ns].clients.has(socket._id))
            {
                socket.close(1008, "socket_id already in use")
                return
            }

            // unauthenticated by default
            socket["_authenticated"] = false

            const calls = new Map<string, IPendingClientCall>()
            this.clientCalls.set(socket, calls)

            // cleanup after the socket gets disconnected
            socket.on("close", () =>
            {
                for (const pending of calls.values())
                    pending.reject(new Error("socket closed"))

                // the namespace is gone if it was closed by closeNamespace()
                const namespace = this.namespaces[ns]
                if (namespace?.clients.get(socket._id) === socket)
                {
                    namespace.clients.delete(socket._id)

                    for (const event of Object.values(namespace.events))
                    {
                        const index = event.sockets.indexOf(socket._id)

                        if (index >= 0) event.sockets.splice(index, 1)
                    }
                }

                // don't keep a namespace that only existed for its clients
                if (!namespace?.clients.size && this.implicitNamespaces.delete(ns))
                    delete this.namespaces[ns]

                this.emit("disconnection", socket)
            })

            if (!this.namespaces[ns])
            {
                this._generateNamespace(ns)
                this.implicitNamespaces.add(ns)
            }

            // store socket and method
            this.namespaces[ns].clients.set(socket._id, socket)

            this.emit("connection", socket, request)
            this._handleRPC(socket, ns)
        })

        this.wss.on("error", (error) => this.emit("error", error))
    }

    /**
   * Registers an RPC method.
   * @method
   * @param {String} name - method name
   * @param {Function} fn - a callee function
   * @param {String} ns - namespace identifier
   * @throws {TypeError}
   * @return {Object} - returns an IMethod object
   */
    register(
        name: string,
        fn: RPCHandler,
        ns = "/"
    )
    {
        this._ensureNamespace(ns)

        this.namespaces[ns].rpc_methods[name] = {
            fn: fn,
            protected: false,
        }

        return {
            protected: () => this._makeProtectedMethod(name, ns),
            public: () => this._makePublicMethod(name, ns),
        } as IMethod
    }

    /**
     * Calls a registered method on a connected client and awaits its response.
     */
    async call(
        socket_id: string,
        method: string,
        params?: IWSRequestParams,
        timeout = 10000,
        ns = "/"
    ): Promise<unknown>
    {
        const socket = this.namespaces[ns]?.clients?.get(socket_id)
        if (!socket || socket.readyState !== NodeWebSocket.OPEN)
            throw new Error("socket not ready")

        const id = randomUUID()
        const message = this.dataPack.encode({ jsonrpc: "2.0", id, method, params })
        const calls = this.clientCalls.get(socket)

        return new Promise((resolve, reject) =>
        {
            const timer = setTimeout(() => fail(new Error("reply timeout")), timeout)
            const finish = () =>
            {
                clearTimeout(timer)
                return calls.delete(id)
            }
            const fail = (error: unknown) =>
            {
                if (finish()) reject(error)
            }

            calls.set(id, {
                resolve: (value) =>
                {
                    if (finish()) resolve(value)
                },
                reject: fail,
            })

            try
            {
                socket.send(message, (error) =>
                {
                    if (error) fail(error)
                })
            }
            catch (error)
            {
                fail(error)
            }
        })
    }

    private _handleClientResponse(socket: IClientWebSocket, message: any)
    {
        if (!message || typeof message !== "object" || "method" in message) return false

        const pending = this.clientCalls.get(socket).get(message.id)
        const hasError = "error" in message
        const hasResult = "result" in message
        if (!pending)
            return message.jsonrpc === "2.0" && "id" in message && (hasError || hasResult)

        if (message.jsonrpc !== "2.0" || hasError === hasResult)
            pending.reject(new Error("Client response malformed"))
        else if (hasError)
            pending.reject(message.error)
        else
            pending.resolve(message.result)

        return true
    }

    /**
   * Sets an auth method.
   * @method
   * @param {Function} fn - an arbitrary auth method
   * @param {String} ns - namespace identifier
   * @throws {TypeError}
   * @return {Undefined}
   */
    setAuth(
        fn: (params: IRPCMethodParams, socket_id: string) => Promise<boolean>,
        ns = "/"
    )
    {
        this.register("rpc.login", fn, ns)
    }

    /**
   * Marks an RPC method as protected.
   * @method
   * @param {String} name - method name
   * @param {String} ns - namespace identifier
   * @return {Undefined}
   */
    private _makeProtectedMethod(name: string, ns = "/")
    {
        this.namespaces[ns].rpc_methods[name].protected = true
    }

    /**
   * Marks an RPC method as public.
   * @method
   * @param {String} name - method name
   * @param {String} ns - namespace identifier
   * @return {Undefined}
   */
    private _makePublicMethod(name: string, ns = "/")
    {
        this.namespaces[ns].rpc_methods[name].protected = false
    }

    /**
   * Marks an event as protected.
   * @method
   * @param {String} name - event name
   * @param {String} ns - namespace identifier
   * @return {Undefined}
   */
    private _makeProtectedEvent(name: string, ns = "/")
    {
        this.namespaces[ns].events[name].protected = true
    }

    /**
   * Marks an event as public.
   * @method
   * @param {String} name - event name
   * @param {String} ns - namespace identifier
   * @return {Undefined}
   */
    private _makePublicEvent(name: string, ns = "/")
    {
        this.namespaces[ns].events[name].protected = false
    }

    /**
   * Removes a namespace and closes all connections
   * @method
   * @param {String} ns - namespace identifier
   * @throws {TypeError}
   * @return {Undefined}
   */
    closeNamespace(ns: string)
    {
        const namespace = this.namespaces[ns]

        if (namespace)
        {
            for (const [name, event] of Object.entries(namespace.events))
                this.off(name, event.forward)

            delete namespace.rpc_methods
            delete namespace.events

            for (const socket of namespace.clients.values()) socket.close()

            delete this.namespaces[ns]
            this.implicitNamespaces.delete(ns)
        }
    }

    /**
   * Creates a new event that can be emitted to clients.
   * @method
   * @param {String} name - event name
   * @param {String} ns - namespace identifier
   * @throws {TypeError}
   * @return {Object} - returns an IEvent object
   */
    event(name: string, ns = "/"): IEvent
    {
        this._ensureNamespace(ns)

        if (this.namespaces[ns].events[name] !== undefined)
            throw new Error(`Already registered event ${ns}${name}`)

        // forward emitted event to subscribers
        const forward = (...params: Array<any>) =>
        {
            // flatten an object if no spreading is wanted
            if (params.length === 1 && params[0] instanceof Object)
                params = params[0]

            for (const socket_id of this.namespaces[ns].events[name].sockets)
            {
                const socket = this.namespaces[ns].clients.get(socket_id)

                if (!socket) continue

                socket.send(
                    this.dataPack.encode({
                        notification: name,
                        params,
                    })
                )
            }
        }

        this.namespaces[ns].events[name] = {
            sockets: [],
            protected: false,
            forward,
        }

        this.on(name, forward)

        return {
            protected: () => this._makeProtectedEvent(name, ns),
            public: () => this._makePublicEvent(name, ns),
        }
    }

    /**
   * Returns a requested namespace object
   * @method
   * @param {String} name - namespace identifier
   * @throws {TypeError}
   * @return {Object} - namespace object
   */
    of(name: string)
    {
        this._ensureNamespace(name)

        const self = this

        return {
            // self.register convenience method
            register(
                fn_name: string,
                fn: RPCHandler
            ): IMethod
            {
                if (arguments.length !== 2)
                    throw new Error("must provide exactly two arguments")

                if (typeof fn_name !== "string")
                    throw new Error("name must be a string")

                if (typeof fn !== "function")
                    throw new Error("handler must be a function")

                return self.register(fn_name, fn, name)
            },

            // self.event convenience method
            event(ev_name: string): IEvent
            {
                if (arguments.length !== 1)
                    throw new Error("must provide exactly one argument")

                if (typeof ev_name !== "string")
                    throw new Error("name must be a string")

                return self.event(ev_name, name)
            },

            // self.eventList convenience method
            get eventList()
            {
                return Object.keys(self.namespaces[name].events)
            },

            /**
       * Emits a specified event to this namespace.
       * @inner
       * @method
       * @param {String} event - event name
       * @param {Array} params - event parameters
       * @return {Undefined}
       */
            emit(event: string, ...params: Array<string>)
            {
                const nsEvent = self.namespaces[name].events[event]

                if (nsEvent)
                    for (const socket_id of nsEvent.sockets)
                    {
                        const socket = self.namespaces[name].clients.get(socket_id)

                        if (!socket) continue

                        socket.send(
                            self.dataPack.encode({
                                notification: event,
                                params,
                            })
                        )
                    }
            },

            /**
       * Returns a name of this namespace.
       * @inner
       * @method
       * @kind constant
       * @return {String}
       */
            get name()
            {
                return name
            },

            /**
       * Returns a hash of websocket objects connected to this namespace.
       * @inner
       * @method
       * @return {Object}
       */
            connected()
            {
                const socket_ids = [...self.namespaces[name].clients.keys()]

                return socket_ids.reduce(
                    (acc, curr) => ({
                        ...acc,
                        [curr]: self.namespaces[name].clients.get(curr),
                    }),
                    {}
                )
            },

            /**
       * Returns a list of client unique identifiers connected to this namespace.
       * @inner
       * @method
       * @return {Array}
       */
            clients()
            {
                return self.namespaces[name]
            },
        }
    }

    /**
   * Lists all created events in a given namespace. Defaults to "/".
   * @method
   * @param {String} ns - namespaces identifier
   * @readonly
   * @return {Array} - returns a list of created events
   */
    eventList(ns = "/")
    {
        if (!this.namespaces[ns]) return []

        return Object.keys(this.namespaces[ns].events)
    }

    /**
   * Creates a JSON-RPC 2.0 compliant error
   * @method
   * @param {Number} code - indicates the error type that occurred
   * @param {String} message - provides a short description of the error
   * @param {String|Object} data - details containing additional information about the error
   * @return {Object}
   */
    createError(code: number, message: string, data: string | object)
    {
        return {
            code: code,
            message: message,
            data: data || null,
        }
    }

    /**
   * Closes the server and terminates all clients.
   * @method
   * @return {Promise}
   */
    close()
    {
        return new Promise<void>((resolve, reject) =>
        {
            try
            {
                this.wss.close()
                this.emit("close")
                resolve()
            }
            catch (error)
            {
                reject(error)
            }
        })
    }

    /**
   * Handles all WebSocket JSON RPC 2.0 requests.
   * @private
   * @param {Object} socket - ws socket instance
   * @param {String} ns - namespaces identifier
   * @return {Undefined}
   */
    private _handleRPC(socket: IClientWebSocket, ns = "/")
    {
        socket.on("message", async (data: NodeWebSocket.RawData, isBinary: boolean) =>
        {
            let parsedData: any

            try
            {
                if (socket.readyState !== NodeWebSocket.OPEN) return

                try
                {
                    const buffer = Array.isArray(data) ? Buffer.concat(data) : data
                    const message = buffer instanceof ArrayBuffer
                        ? (isBinary ? buffer : Buffer.from(buffer).toString())
                        : (isBinary ? Uint8Array.from(buffer).buffer : buffer.toString())

                    parsedData = this.dataPack.decode(message)
                }
                catch (error)
                {
                    return socket.send(
                        this.dataPack.encode({
                            jsonrpc: "2.0",
                            error: createError(-32700, error.toString()),
                            id: null,
                        })
                    )
                }

                if (Array.isArray(parsedData))
                {
                    if (!parsedData.length)
                        return socket.send(
                            this.dataPack.encode({
                                jsonrpc: "2.0",
                                error: createError(-32600, "Invalid array"),
                                id: null,
                            })
                        )

                    const responses = []

                    for (const message of parsedData)
                    {
                        if (this._handleClientResponse(socket, message)) continue

                        const response = await this._runMethod(message, socket, ns)

                        if (!response) continue

                        responses.push(response)
                    }

                    if (!responses.length) return

                    return socket.send(this.dataPack.encode(responses))
                }

                if (this._handleClientResponse(socket, parsedData)) return

                const response = await this._runMethod(parsedData, socket, ns)

                if (!response) return

                return socket.send(this.dataPack.encode(response))
            }
            catch
            {
                if (socket.readyState !== 1) return

                try
                {
                    return socket.send(
                        this.dataPack.encode({
                            jsonrpc: "2.0",
                            error: createError(-32603),
                            id: parsedData?.id ?? null,
                        })
                    )
                }
                catch
                {
                    socket.close()
                }
            }
        })
    }

    /**
   * Runs a defined RPC method.
   * @private
   * @param {Object} message - a message received
   * @param {Object} socket - ws socket instance the message was received on
   * @param {String} ns - namespaces identifier
   * @return {Object|undefined}
   */
    private async _runMethod(message: any, socket: IClientWebSocket, ns = "/")
    {
        const socket_id = socket._id

        if (typeof message !== "object" || message === null)
            return {
                jsonrpc: "2.0",
                error: createError(-32600),
                id: null,
            }

        if (message.jsonrpc !== "2.0")
            return {
                jsonrpc: "2.0",
                error: createError(-32600, "Invalid JSON RPC version"),
                id: message.id || null,
            }

        if (!message.method)
            return {
                jsonrpc: "2.0",
                error: createError(-32602, "Method not specified"),
                id: message.id || null,
            }

        if (typeof message.method !== "string")
            return {
                jsonrpc: "2.0",
                error: createError(-32600, "Invalid method name"),
                id: message.id || null,
            }

        if (message.method === "rpc.on" || message.method === "rpc.off")
        {
            // the socket is gone and its id may already belong to another client
            if (this.namespaces[ns]?.clients.get(socket_id) !== socket) return

            if (message.params === undefined)
                return {
                    jsonrpc: "2.0",
                    error: createError(-32000),
                    id: message.id ?? null,
                }

            if (!Array.isArray(message.params) ||
                message.params.some((name: unknown) => typeof name !== "string"))
                return {
                    jsonrpc: "2.0",
                    error: createError(-32602),
                    id: message.id ?? null,
                }
        }
        else if (message.params && typeof message.params === "string")
            return {
                jsonrpc: "2.0",
                error: createError(-32600),
                id: message.id || null,
            }

        if (message.method === "rpc.on")
        {
            const results: IRPCResult = Object.create(null)

            const event_names = Object.keys(this.namespaces[ns].events)

            for (const name of message.params)
            {
                const index = event_names.indexOf(name)
                const namespace = this.namespaces[ns]

                if (index === -1)
                {
                    results[name] = "provided event invalid"
                    continue
                }

                // reject request if event is protected and if client is not authenticated
                if (
                    namespace.events[event_names[index]].protected === true &&
          socket["_authenticated"] === false
                )
                {
                    return {
                        jsonrpc: "2.0",
                        error: createError(-32606),
                        id: message.id || null,
                    }
                }

                const socket_index =
          namespace.events[event_names[index]].sockets.indexOf(socket_id)
                if (socket_index >= 0)
                {
                    results[name] = "socket has already been subscribed to event"
                    continue
                }
                namespace.events[event_names[index]].sockets.push(socket_id)

                results[name] = "ok"
            }

            return {
                jsonrpc: "2.0",
                result: results,
                id: message.id || null,
            }
        }
        else if (message.method === "rpc.off")
        {
            const results: IRPCResult = Object.create(null)

            for (const name of message.params)
            {
                if (!this.namespaces[ns].events[name])
                {
                    results[name] = "provided event invalid"
                    continue
                }

                const index =
          this.namespaces[ns].events[name].sockets.indexOf(socket_id)

                if (index === -1)
                {
                    results[name] = "not subscribed"
                    continue
                }

                this.namespaces[ns].events[name].sockets.splice(index, 1)
                results[name] = "ok"
            }

            return {
                jsonrpc: "2.0",
                result: results,
                id: message.id || null,
            }
        }
        else if (message.method === "rpc.login")
        {
            if (!message.params)
                return {
                    jsonrpc: "2.0",
                    error: createError(-32604),
                    id: message.id || null,
                }
        }

        if (!this.namespaces[ns].rpc_methods[message.method])
        {
            return {
                jsonrpc: "2.0",
                error: createError(-32601),
                id: message.id || null,
            }
        }

        // reject request if method is protected and if client is not authenticated
        if (
            this.namespaces[ns].rpc_methods[message.method].protected === true &&
      socket["_authenticated"] === false
        )
        {
            return {
                jsonrpc: "2.0",
                error: createError(-32605),
                id: message.id || null,
            }
        }

        let response
        try
        {
            response = await this.namespaces[ns].rpc_methods[message.method].fn(
                message.params,
                socket_id
            )
        }
        catch (error)
        {
            if (!message.id) return

            if (error instanceof Error)
                return {
                    jsonrpc: "2.0",
                    error: {
                        code: -32000,
                        message: error.name,
                        data: error.message,
                    },
                    id: message.id,
                }

            return {
                jsonrpc: "2.0",
                error: error,
                id: message.id,
            }
        }

        // client sent a notification, so we won't need a reply
        if (!message.id) return

        // if login middleware returned true, set connection as authenticated
        if (message.method === "rpc.login" && response === true)
            socket["_authenticated"] = true

        return {
            jsonrpc: "2.0",
            result: response,
            id: message.id,
        }
    }

    /**
   * Makes sure a namespace exists and is kept without any connected clients.
   * @private
   * @param {String} name - namespaces identifier
   * @return {undefined}
   */
    private _ensureNamespace(name: string)
    {
        if (!this.namespaces[name]) this._generateNamespace(name)

        this.implicitNamespaces.delete(name)
    }

    /**
   * Generate a new namespace store.
   * Also preregister some special namespace methods.
   * @private
   * @param {String} name - namespaces identifier
   * @return {undefined}
   */
    private _generateNamespace(name: string)
    {
        this.namespaces[name] = {
            rpc_methods: Object.assign(Object.create(null), {
                __listMethods: {
                    fn: () => Object.keys(this.namespaces[name].rpc_methods),
                    protected: false,
                },
            }),
            clients: new Map(),
            events: Object.create(null),
        }
    }
}

const RPC_ERRORS = new Map([
    [-32000, "Event not provided"],
    [-32600, "Invalid Request"],
    [-32601, "Method not found"],
    [-32602, "Invalid params"],
    [-32603, "Internal error"],
    [-32604, "Params not found"],
    [-32605, "Method forbidden"],
    [-32606, "Event forbidden"],
    [-32700, "Parse error"],
])

/**
 * Creates a JSON-RPC 2.0-compliant error.
 * @param {Number} code - error code
 * @param {String} details - error details
 * @return {Object}
 */
export function createError(code: number, details?: string)
{
    const error: IRPCError = {
        code: code,
        message: RPC_ERRORS.get(code) || "Internal Server Error",
    }

    if (details) error["data"] = details

    return error
}
