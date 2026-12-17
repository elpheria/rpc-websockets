/**
 * WebSocket implements a browser-side WebSocket specification.
 * @module Client
 */

"use strict"

import { EventEmitter } from "eventemitter3"

import {
    BrowserWebSocketType,
    NodeWebSocketType,
    IWSClientAdditionalOptions,
} from "./client.types.js"

export type WebSocketBrowserOptions = {
    /**
     * One or more protocols passed to the websocket constructor
     * @link https://developer.mozilla.org/en-US/docs/Web/API/WebSocket/WebSocket
     */
    protocols?: string | string[]
}

class WebSocketBrowserImpl extends EventEmitter
{
    socket: BrowserWebSocketType

    /** Instantiate a WebSocket class
   * @constructor
   * @param {String} address - url to a websocket server
   * @param {WebSocketBrowserOptions} options - websocket options
   * @return {WebSocketBrowserImpl} - returns a WebSocket instance
   */
    constructor(address: string, options: WebSocketBrowserOptions)
    {
        super()

        this.socket = new window.WebSocket(address, options.protocols)
        this.socket.binaryType = "arraybuffer"

        this.socket.onopen = () => this.emit("open")
        this.socket.onmessage = (event) => this.emit("message", event.data)
        this.socket.onerror = (error) => this.emit("error", error)
        this.socket.onclose = (event) =>
        {
            this.emit("close", event.code, event.reason)
        }
    }

    /**
   * Sends data through a websocket connection
   * @method
   * @param {(String|Object)} data - data to be sent via websocket
   * @param {Object} optionsOrCallback - ws options
   * @param {Function} callback - a callback called once the data is sent
   * @return {Undefined}
   */
    send(
        data: Parameters<BrowserWebSocketType["send"]>[0],
        optionsOrCallback: (
      error?: Error
    ) => void | Parameters<NodeWebSocketType["send"]>[1],
        callback?: () => void
    )
    {
        const cb = callback || optionsOrCallback

        try
        {
            this.socket.send(data)
            cb()
        }
        catch (error)
        {
            cb(error)
        }
    }

    /**
   * Closes an underlying socket
   * @method
   * @param {Number} code - status code explaining why the connection is being closed
   * @param {String} reason - a description why the connection is closing
   * @return {Undefined}
   * @throws {Error}
   */
    close(code?: number, reason?: string)
    {
        this.socket.close(code, reason)
    }

    addEventListener<K extends keyof WebSocketEventMap>(
        type: K,
        listener: (ev: WebSocketEventMap[K]) => any,
        options?: boolean | AddEventListenerOptions
    ): void
    {
        this.socket.addEventListener(type, listener, options)
    }
}

/**
 * factory method for common WebSocket instance
 * @method
 * @param {String} address - url to a websocket server
 * @param {(Object)} options - websocket options
 * @return {Undefined}
 */
export function WebSocket(
    address: string,
    options: IWSClientAdditionalOptions & WebSocketBrowserOptions
)
{
    return new WebSocketBrowserImpl(address, options)
}
