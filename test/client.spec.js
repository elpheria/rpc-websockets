/* eslint no-unused-vars: "off" */
/* eslint max-len: "off" */

"use strict"

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const should = require("chai").should()
const expect = require("chai").expect
const { once } = require("node:events")
const { setTimeout: delay } = require("node:timers/promises")
const BrowserClient = require("../dist/index.browser.cjs").Client
const WebSocketServer = require("../dist/index.cjs").Server
const CommonClient = require("../dist/index.cjs").CommonClient

const WebSocket = require("../dist/index.cjs").Client
const SERVER_HOST = "localhost"
const SERVER_PORT = 0 // random free port

describe("Client dataPack", function()
{
    for (const [platform, Client] of [["Node.js", WebSocket], ["browser", BrowserClient]])
    {
        it(`should round-trip binary RPC frames in ${platform}`, async function()
        {
            const dataPack = {
                encode: (value) => new TextEncoder().encode(JSON.stringify(value)).buffer,
                decode: (value) =>
                {
                    expect(value).to.be.instanceOf(ArrayBuffer)
                    return JSON.parse(new TextDecoder().decode(value))
                }
            }
            const server = new WebSocketServer({ host: "127.0.0.1", port: SERVER_PORT }, dataPack)
            const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
            let client

            try
            {
                await once(server, "listening")
                server.of("/chat").register("echo", async (params, socketId) => [params, socketId])

                if (platform === "browser")
                    globalThis.window = { WebSocket: globalThis.WebSocket || require("ws") }

                const address = `ws://127.0.0.1:${server.wss.address().port}/chat?socket_id=codec-test`
                client = new Client(address, { reconnect: false }, undefined, dataPack)
                await once(client, "open")

                expect(await client.call("echo", ["こんにちは"], 500)).to.deep.equal([["こんにちは"], "codec-test"])

                client.register("echo", (params) => params)
                expect(await server.call("codec-test", "echo", ["こんにちは"], 500, "/chat"))
                    .to.deep.equal(["こんにちは"])
            }
            finally
            {
                client?.close()
                if (originalWindow)
                    Object.defineProperty(globalThis, "window", originalWindow)
                else
                    delete globalThis.window
                await server.close()
            }
        })

        it(`should use a custom text codec for a ${platform} RPC round trip`, async function()
        {
            const dataPack = {
                encode: (value) => JSON.stringify({ rpc: value }),
                decode: (value) => JSON.parse(value).rpc
            }
            const server = new WebSocketServer({ host: "127.0.0.1", port: SERVER_PORT }, dataPack)
            const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
            let client

            try
            {
                await once(server, "listening")
                server.register("greet", () => "Hello")

                if (platform === "browser")
                    globalThis.window = { WebSocket: require("ws") }

                const address = `ws://127.0.0.1:${server.wss.address().port}`
                client = new Client(address, { reconnect: false }, undefined, dataPack)
                await once(client, "open")

                expect(await client.call("greet", [], 500)).to.equal("Hello")
            }
            finally
            {
                client?.close()
                if (originalWindow)
                    Object.defineProperty(globalThis, "window", originalWindow)
                else
                    delete globalThis.window
                await server.close()
            }
        })
    }
})

describe("WebSocket integration", function()
{
    let server

    beforeEach(async function()
    {
        server = new WebSocketServer({ host: "127.0.0.1", port: 0 })
        await once(server, "listening")
    })

    afterEach(async function()
    {
        for (const socket of server.wss.clients) socket.terminate()
        await server.close()
    })

    it("passes browser subprotocols through to the WebSocket handshake", async function()
    {
        const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
        globalThis.window = { WebSocket: globalThis.WebSocket || require("ws") }
        let client

        try
        {
            const connected = once(server, "connection")
            client = new BrowserClient(`ws://127.0.0.1:${server.wss.address().port}`, {
                protocols: ["rpc-test", "fallback"],
                reconnect: false
            })
            const [[socket, request]] = await Promise.all([connected, once(client, "open")])
            expect(request.headers["sec-websocket-protocol"]).to.equal("rpc-test, fallback")
            expect(socket.protocol).to.equal("rpc-test")
        }
        finally
        {
            client?.close()
            if (originalWindow)
                Object.defineProperty(globalThis, "window", originalWindow)
            else
                delete globalThis.window
        }
    })

    it("reports when a Node.js server never completes the WebSocket handshake", async function()
    {
        // Attach a server that intentionally leaves the upgrade request unanswered.
        const http = require("node:http").createServer()
        let socket
        http.on("upgrade", (_request, connection) => { socket = connection })
        http.listen(0, "127.0.0.1")
        await once(http, "listening")
        const client = new WebSocket(`ws://127.0.0.1:${http.address().port}`, {
            handshakeTimeout: 75,
            reconnect: false
        })

        try
        {
            const [event] = await once(client, "error")
            expect(event.message).to.match(/opening handshake has timed out/i)
        }
        finally
        {
            client.close()
            socket?.destroy()
            await new Promise((resolve) => http.close(resolve))
        }
    })

    it("returns client RPC handler results to the server", async function()
    {
        const connected = once(server, "connection")
        const client = new WebSocket(`ws://127.0.0.1:${server.wss.address().port}/chat`, {
            reconnect: false
        })
        client.register("acknowledge", async ({ message }) =>
        {
            // A nested call confirms both peers can make concurrent requests.
            return { received: await client.call("echo", [message], 500) }
        })
        client.register("fail", () => { throw new Error("local error details") })
        client.register("stall", () => new Promise(() => {}))
        server.of("/chat").register("echo", ([message]) => message)

        try
        {
            await once(client, "open")
            const [socket] = await connected
            const call = (method, params, timeout = 500) => server.call(socket._id, method, params, timeout, "/chat")

            expect(await call("acknowledge", { message: "hello" })).to.deep.equal({ received: "hello" })

            for (const [method, code] of [["missing", -32601], ["fail", -32603]])
            {
                const error = await call(method).then(
                    () => { throw new Error("expected client call to reject") },
                    (reason) => reason
                )
                expect(error.code).to.equal(code)
            }

            const timeout = await call("stall", undefined, 30).catch((error) => error)
            expect(timeout.message).to.equal("reply timeout")

            const pending = call("stall").catch((error) => error)
            client.close()
            expect((await pending).message).to.equal("socket closed")
        }
        finally
        {
            client.close()
        }
    })

    it("broadcasts an event without a delivery acknowledgement", async function()
    {
        server.event("delivery")
        const client = new WebSocket(`ws://127.0.0.1:${server.wss.address().port}`, {
            reconnect: false
        })

        try
        {
            await once(client, "open")
            await client.subscribe("delivery")
            const received = once(client, "delivery")
            expect(server.emit("delivery", "message")).to.equal(true)
            expect(await received).to.deep.equal(["message"])
        }
        finally
        {
            client.close()
        }
    })

    it("looks up the method and method list in the namespace selected by the URL", async function()
    {
        server.register("/test", () => "root")
        server.of("/chat").register("/test", () => "chat")
        server.of("/chat").register("chatOnly", () => true)

        const address = `ws://127.0.0.1:${server.wss.address().port}`
        const clients = [new WebSocket(address), new WebSocket(`${address}/chat`)]

        try
        {
            await Promise.all(clients.map((client) => once(client, "open")))
            expect(await clients[0].call("/test", undefined, 500)).to.equal("root")
            expect(await clients[1].call("/test", undefined, 500)).to.equal("chat")
            expect(await clients[0].listMethods()).not.to.include("chatOnly")
            expect(await clients[1].listMethods()).to.include("chatOnly")
        }
        finally
        {
            clients.forEach((client) => client.close())
        }
    })
})

describe("Client malformed server messages", function()
{
    function createClient(generate_request_id)
    {
        const listeners = {}
        let sent
        const socket = {
            addEventListener(type, listener)
            {
                listeners[type] = listener
            },
            send(data)
            {
                sent = data
            },
            close() {},
        }
        const client = new CommonClient(() => socket, "ws://unused", {}, generate_request_id)
        listeners.open()

        return {
            client,
            receive(data)
            {
                listeners.message({ data: typeof data === "string" ? data : JSON.stringify(data) })
            },
            request()
            {
                return JSON.parse(sent)
            },
        }
    }

    it("ignores responses with inherited Object property ids and resolves the real response", async function()
    {
        for (const id of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])
        {
            const { client, receive, request } = createClient()
            const pending = client.call("ping", [], 500)

            receive({ jsonrpc: "2.0", result: "bogus", id })
            receive({ jsonrpc: "2.0", result: "pong", id: request().id })

            expect(await pending).to.equal("pong")
            expect(Object.keys(client.queue)).to.be.empty
            client.close()
        }
    })

    it("resolves calls whose generated id is an inherited property name", async function()
    {
        for (const id of ["constructor", "__proto__"])
        {
            const { client, receive } = createClient(() => id)
            const pending = client.call("ping", [], 500)

            receive({ jsonrpc: "2.0", result: "pong", id })

            expect(await pending).to.equal("pong")
            expect(Object.keys(client.queue)).to.be.empty
            client.close()
        }
    })

    it("ignores non-object and undecodable messages and resolves the real response", async function()
    {
        const { client, receive, request } = createClient()
        const pending = client.call("ping", [], 500)

        for (const raw of ["null", "42", '"hello"', "true", "[]", "not-json{"])
            receive(raw)

        receive({ jsonrpc: "2.0", result: "pong", id: request().id })

        expect(await pending).to.equal("pong")
        expect(Object.keys(client.queue)).to.be.empty
        client.close()
    })

    it("ignores responses with an unknown id and resolves the real response", async function()
    {
        const { client, receive, request } = createClient()
        const pending = client.call("ping", [], 500)

        receive({ jsonrpc: "2.0", result: "bogus", id: "unknown-123" })
        receive({ jsonrpc: "2.0", result: "pong", id: request().id })

        expect(await pending).to.equal("pong")
        expect(Object.keys(client.queue)).to.be.empty
        client.close()
    })

    it("ignores non-string methods and non-scalar ids without an unhandled rejection", async function()
    {
        const rejections = []
        const onRejection = (error) => rejections.push(error)
        const listeners = process.listeners("unhandledRejection")
        process.removeAllListeners("unhandledRejection")
        process.on("unhandledRejection", onRejection)

        try
        {
            const { client, receive, request } = createClient()
            const pending = client.call("ping", [], 500)

            receive({ method: { toString: () => "bogus" } })
            receive({ jsonrpc: "2.0", result: "bogus", id: { toString: () => request().id } })
            receive({ jsonrpc: "2.0", result: "bogus", id: null })
            receive({ jsonrpc: "2.0", result: "pong", id: request().id })

            expect(await pending).to.equal("pong")
            expect(Object.keys(client.queue)).to.be.empty
            await delay(0)
            expect(rejections).to.deep.equal([])
            client.close()
        }
        finally
        {
            process.off("unhandledRejection", onRejection)
            for (const listener of listeners) process.on("unhandledRejection", listener)
        }
    })

    it("forwards notification params that are objects with inherited names", async function()
    {
        const { client, receive } = createClient()
        const received = []
        client.on("ev", (...args) => received.push(args))

        receive({ notification: "ev", params: { constructor: "x" } })
        await delay(0)

        expect(received).to.deep.equal([[{ constructor: "x" }]])
        client.close()
    })

    it("emits notifications without params with no arguments", function()
    {
        const { client, receive } = createClient()
        const received = []
        client.on("ev", (...args) => received.push(args))

        receive({ notification: "ev" })
        receive({ notification: "ev", params: null })
        receive({ notification: "ev", params: 42 })
        receive({ notification: "unlistened" })

        expect(received).to.deep.equal([[], [], []])
        client.close()
    })

    it("still forwards notification params as arguments", async function()
    {
        const { client, receive } = createClient()
        const received = []
        client.on("ev", (...args) => received.push(args))

        receive({ notification: "ev", params: ["a", "b"] })
        receive({ notification: "ev", params: { foo: "bar" } })
        await delay(0)

        expect(received).to.deep.equal([["a", "b"], [{ foo: "bar" }]])
        client.close()
    })

    it("rejects responses with both or neither of result and error", async function()
    {
        for (const response of [{ error: { code: 1 }, result: "x" }, {}])
        {
            const { client, receive, request } = createClient()
            const pending = client.call("ping", [], 500)
            const outcome = pending.catch((error) => error)

            receive({ jsonrpc: "2.0", id: request().id, ...response })

            expect(await outcome).to.be.instanceOf(Error)
            expect((await outcome).message).to.match(/malformed/)
            expect(Object.keys(client.queue)).to.be.empty
            client.close()
        }
    })
})

describe("Client", function()
{
    let server = null, host = null, port = null

    before(function(done)
    {
        runServer(Math.floor(Math.random() * (65536 - 40001) + 40000))
            .then((srv) =>
            {
                server = srv
                host = server.wss.options.host
                port = server.wss.options.port

                server.register("greet", function()
                {
                    return "Hello, subscriber!"
                })

                server.register("sum", function(args)
                {
                    return args[0] + args[1]
                })

                server.register("notification", function()
                {
                    return true
                })

                server.register("cryptic", function()
                {
                    return "boohoo"
                }).protected()

                server.register("hang", function()
                {
                    return new Promise(function(resolve, reject)
                    {
                        try
                        {
                            setTimeout(function() { resolve() }, 3000)
                        }
                        catch (e)
                        {
                            reject(e)
                        }
                    })
                })

                server.setAuth(function(data)
                {
                    if (data.username === "foo" && data.password === "bar")
                        return true
                    else
                        return false
                })

                server.event("newsUpdate")
                server.event("newMessage")
                server.event("newMessage", "/chat")
                server.event("chatMessage", "/chat")

                done()
            })
    })

    after(function(done)
    {
        server.close().then(done)
    })

    it("should return a new instance", function()
    {
        const client = new WebSocket("ws://" + host + ":" + port)
        client.should.be.an.instanceOf(WebSocket)
    })

    describe(".connect", function()
    {
        it("should explicitly connect to server", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port, { autoconnect: false })
            client.should.be.an.instanceOf(WebSocket)

            client.connect()
            client.on("open", done)
        })
    })

    it("should get registered methods from server", function(done)
    {
        const client = new WebSocket("ws://" + host + ":" + port)
        client.should.be.an.instanceOf(WebSocket)

        client.on("open", function()
        {
            client.listMethods().then(function(response)
            {
                response.should.be.an.instanceOf(Array)
                done()
                client.close()
            })
        })
    })

    describe(".call", function()
    {
        it("should resolve a reply received before the send callback", async function()
        {
            const listeners = {}
            let completeSend
            const socket = {
                addEventListener(type, listener)
                {
                    listeners[type] = listener
                },
                send(data, options, callback)
                {
                    const { id } = JSON.parse(data)
                    completeSend = callback
                    listeners.message({
                        data: JSON.stringify({ jsonrpc: "2.0", id, result: "ok" })
                    })
                }
            }
            const client = new CommonClient(() => socket, "ws://unused")
            listeners.open()

            const response = client.call("greet", [], 100)
            completeSend()

            expect(await response).to.equal("ok")
            expect(Object.keys(client.queue)).to.be.empty
        })

        it("should call an RPC method without parameters and receive a valid response", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.call("greet").then(function(response)
                {
                    response.should.equal("Hello, subscriber!")

                    done()
                    client.close()
                }, function(error)
                {
                    done(error)
                })
            })

            client.on("error", (error) => console.log(error))
        })

        it("should call an RPC method with parameters and receive a valid response", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.call("sum", [5, 3]).then(function(response)
                {
                    response.should.equal(8)

                    done()
                    client.close()
                }, function(error)
                {
                    done(error)
                })
            })
        })

        it("should call an RPC method with string id and receive a valid response", function(done)
        {
            let count = 1
            const client = new WebSocket("ws://" + host + ":" + port, {}, (method) =>
            {
                count = count + 1
                return `${method}-${count}`
            })

            client.on("open", function()
            {
                client.call("sum", [5, 3]).then(function(response)
                {
                    response.should.equal(8)

                    done()
                    client.close()
                }, function(error)
                {
                    done(error)
                })
            })
        })

        it("should call two RPC methods in parralel with a valid response", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                const both = Promise.all([
                    client.call("greet"),
                    client.call("sum", [5, 3])
                ])

                both.then(function(response)
                {
                    response[0].should.equal("Hello, subscriber!")
                    response[1].should.equal(8)

                    done()
                    client.close()
                }, function(error)
                {
                    done(error)
                })
            })

            client.on("error", (error) => console.log(error))
        })

        it("should call two RPC methods in a row with a valid response", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.call("greet").then(function(response)
                {
                    response.should.equal("Hello, subscriber!")
                    client.call("sum", [5, 3]).then(function(response)
                    {
                        response.should.equal(8)

                        done()
                        client.close()
                    }, function(error)
                    {
                        done(error)
                    })
                }, function(error)
                {
                    done(error)
                })
            })

            client.on("error", (error) => console.log(error))
        })

        it("should forward ws options to ws.send", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.call("greet", {}, { binary: true }).then(function(response)
                {
                    response.should.equal("Hello, subscriber!")

                    done()
                    client.close()
                }, function(error)
                {
                    done(error)
                })
            })

            client.on("error", (error) => console.log(error))
        })

        it("should correctly throw if nonexistent method called", function()
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                let exception = false

                client.call("nonexistent").then(function()
                {
                    exception = true
                })
                    .catch(function(error)
                    {
                        expect(error.code).to.exist
                        expect(error.message).to.exist
                    })

                expect(exception).to.be.false
            })
        })

        it("should throw Error on reply timeout", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.call("hang", null, 20).then(function()
                {
                    done(new Error("didn't hang"))
                })
                    .catch(function(error)
                    {
                        expect(error.message).to.equal("reply timeout")
                        done()
                    })
            })
        })

        it("should reject pending calls when the connection closes", async function()
        {
            const server = await runServer()
            const client = new WebSocket(`ws://${SERVER_HOST}:${server.wss.address().port}`, {
                reconnect: false,
            })

            try
            {
                server.register("never", () => new Promise(() => {}))
                await new Promise((resolve) => client.on("open", resolve))

                const calls = [client.call("never"), client.call("never", [], 5000)]
                    .map((call) => call.then(() => null, (error) => error.message))
                await client.call("__listMethods")
                for (const socket of server.wss.clients) socket.terminate()

                expect(await Promise.race([Promise.all(calls), delay(500)]))
                    .to.deep.equal(["socket closed", "socket closed"])
            }
            finally
            {
                client.close()
                await server.close()
            }
        })

        it("should call a protected RPC method and receive an error", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.call("cryptic")
                    .then(function(response)
                    {
                        expect(response.code).to.exist
                        expect(response.message).to.exist
                        done(new Error("should not be authorized to run this method"))
                        client.close()
                    }, function(error)
                    {
                        expect(error.code).to.exist
                        expect(error.message).to.exist
                        expect(error.code).to.equal(-32605)
                        expect(error.message).to.equal("Method forbidden")
                        done()
                    })
            })

            client.on("error", (error) => console.log(error))
        })

        it("should call a protected RPC method and receive a response", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.login({
                    username: "foo",
                    password: "bar"
                }).then(function()
                {
                    client.call("cryptic").then(function(response)
                    {
                        response.should.equal("boohoo")
                        done()
                        client.close()
                    }, function(error)
                    {
                        done(error)
                    })
                })
            })

            client.on("error", (error) => console.log(error))
        })
    })

    describe(".login", function()
    {
        it("should throw if wrong credentials were provided", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.login({
                    username: "fooz",
                    password: "barz"
                }).catch(function(error)
                {
                    expect(error).to.be.an("Error")
                    expect(error.message).to.equal("authentication failed")
                    done()
                })
            })
        })

        it("should succeed if correct credentials were provided", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                try
                {
                    client.login({
                        username: "foo",
                        password: "bar"
                    }).then(function(response)
                    {
                        expect(response).to.be.true
                        done()
                        client.close()
                    }).catch(function(err)
                    {
                        console.log(err)
                        done(err)
                        client.close()
                    })
                }
                catch (error)
                {
                    throw new Error(error)
                }
            })
        })
    })

    describe(".notify", function()
    {
        it("should send a notification", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.notify("notification").then(function()
                {
                    done()
                    client.close()
                }, function(error)
                {
                    done(error)
                })
            })
        })
    })

    describe(".subscribe", function()
    {
        let client = null

        before(function(done)
        {
            client = new WebSocket("ws://" + host + ":" + port)
            client.once("open", done)
        })

        after(function(done)
        {
            client.close()
            done()
        })

        it("should subscribe to an event", function(done)
        {
            client.subscribe("newsUpdate").then(function(data)
            {
                data.should.have.property("newsUpdate")
                data.newsUpdate.should.equal("ok")
                done()
            }).catch(function(error)
            {
                done(error)
            })
        })

        it("should subscribe to multiple events", function(done)
        {
            client.subscribe([ "newsUpdate", "orderUpdate" ]).then(function(data)
            {
                data.should.have.property("newsUpdate")
                data.should.have.property("orderUpdate")
                done()
            }).catch(function(error)
            {
                done(error)
            })
        })

        it("should reject if a single event can't be subscribed to", async function()
        {
            const error = await client.subscribe("missing").then(() => null, (e) => e)

            expect(error).to.be.an.instanceOf(Error)
            expect(error.message).to.equal(
                "Failed subscribing to an event 'missing' with: provided event invalid")
        })

        it("should return status data if multiple events are provided", async function()
        {
            expect(await client.subscribe(["missing"]))
                .to.deep.equal({ missing: "provided event invalid" })
        })

        it("should throw Error if event is not registered", function()
        {
            client.subscribe("inexistent").catch(function(error)
            {
                error.name.should.equal("Error")
                error.message.should.equal("Failed subscribing to an event 'inexistent' with: provided event invalid")
            })
        })

        it("should throw an error if event name not provided", function()
        {
            client.subscribe().catch(function(error)
            {
                error.code.should.equal(-32000)
            })
        })

        it("should receive an event with no values", function(done)
        {
            server.emit("newsUpdate")

            client.once("newsUpdate", function()
            {
                done()
            })
        })

        it("should receive an event with a single value", function(done)
        {
            server.emit("newsUpdate", "fox")

            client.once("newsUpdate", function(values)
            {
                values.should.equal("fox")
                done()
            })
        })

        it("should receive an event with multiple values", function(done)
        {
            server.emit("newsUpdate", "fox", "mtv", "eurosport")

            client.once("newsUpdate", function(arg1, arg2, arg3)
            {
                arg1.should.equal("fox")
                arg2.should.equal("mtv")
                arg3.should.equal("eurosport")
                done()
            })
        })

        for (const [name, value, expected] of [
            ["Date", new Date(0), "1970-01-01T00:00:00.000Z"],
            ["toJSON to string", { toJSON: () => "abc123" }, "abc123"],
            ["toJSON to object", { toJSON: () => ({ foo: "bar" }) }, { foo: "bar" }],
        ])
            it(`should receive an event with a single value (${name})`, async function()
            {
                const received = new Promise((resolve) =>
                    client.once("newsUpdate", (...values) => resolve(values)))
                server.emit("newsUpdate", value)
                expect(await received).to.deep.equal([expected])
            })

        it("should receive an event with a single object value", function(done)
        {
            server.emit("newsUpdate", { foo: "bar", boo: "baz" })

            client.once("newsUpdate", function(obj)
            {
                obj.should.be.an.instanceOf(Object)
                expect(obj).to.deep.equal({ foo: "bar", boo: "baz" })
                done()
            })
        })
    })

    describe(".unsubscribe", function()
    {
        let client = null

        before(function(done)
        {
            client = new WebSocket("ws://" + host + ":" + port)

            client.once("open", done)
        })

        after(function(done)
        {
            client.close()
            done()
        })

        it("should unsubscribe from an event", function(done)
        {
            client.subscribe("newsUpdate").then(function()
            {
                client.unsubscribe("newsUpdate").then(function(data)
                {
                    data.should.have.property("newsUpdate")
                    data.newsUpdate.should.equal("ok")
                    done()
                })
            }).catch(function(error)
            {
                done(error)
            })
        })

        it("should reject if a single event can't be unsubscribed from", async function()
        {
            const error = await client.unsubscribe("missing").then(() => null, (e) => e)

            expect(error).to.be.an.instanceOf(Error)
            expect(error.message).to.equal(
                "Failed unsubscribing from an event 'missing' with: provided event invalid")
        })

        it("should unsubscribe from multiple events", function(done)
        {
            client.subscribe([ "newsUpdate", "orderUpdate" ]).then(function()
            {
                client.unsubscribe([ "newsUpdate", "orderUpdate" ]).then(function(data)
                {
                    data.should.have.property("newsUpdate")
                    data.newsUpdate.should.equal("ok")
                    done()
                })
            }).catch(function(error)
            {
                done(error)
            })
        })

        it("should throw an error if event name not provided", function()
        {
            client.unsubscribe().catch(function(error)
            {
                error.code.should.equal(-32000)
                error.message.should.equal("Event not provided")
            })
        })
    })

    describe(".namespace", function()
    {
        let client = null

        before(function(done)
        {
            client = new WebSocket("ws://" + host + ":" + port + "/chat")

            client.on("open", done)
        })

        after(function(done)
        {
            client.close()
            done()
        })

        it("should subscribe to an event", function(done)
        {
            client.subscribe("newMessage").then(function(data)
            {
                data.should.have.property("newMessage")
                data.newMessage.should.equal("ok")
                done()
            }).catch(function(error)
            {
                done(error)
            })
        })

        it("should subscribe to multiple events", function(done)
        {
            client.subscribe([ "newsUpdate", "orderUpdate" ]).then(function(data)
            {
                data.should.have.property("newsUpdate")
                data.should.have.property("orderUpdate")
                done()
            }).catch(function(error)
            {
                done(error)
            })
        })

        it("should not receive an event from a joined namespace if wasn't subscribed", function(done)
        {
            const chat = server.of("/chat")
            chat.emit("chatMessage")
            let received = false
            client.once("chatMessage", function ()
            {
                received = true
            })
            setTimeout(function ()
            {
                if (received)
                {
                    done(new Error("should not receive the event as didn't subscribed"))
                }
                else
                {
                    done()
                }
            }, 500)
        })

        it("should receive an event from a joined namespace after subscribed", function (done)
        {
            client.subscribe("chatMessage").then(function (data)
            {
                data.should.have.property("chatMessage")
                data.chatMessage.should.equal("ok")
                const chat = server.of("/chat")
                chat.emit("chatMessage")
                client.once("chatMessage", function ()
                {
                    done()
                })
            }).catch(function (error)
            {
                done(error)
            })
        })

        it("should receive params from an event correctly", function(done)
        {
            const ns = server.of("/test")
            ns.event("test")

            var client = new WebSocket("ws://" + host + ":" + port + "/test")

            client.on("open", function()
            {
                client.subscribe("test").then(function ()
                {
                    client.on("test", function (...args)
                    {
                        args.should.eql(["aaaa", "bbbb", "cccc"])
                        client.close()
                        done()
                    })

                    ns.emit("test", "aaaa", "bbbb", "cccc")
                })
            })
        })
    })

    describe(".close", function()
    {
        it("should not reconnect after closing during the initial handshake", async function()
        {
            const client = new WebSocket("ws://" + host + ":" + port, { reconnect_interval: 10 })
            let opens = 0
            client.on("open", () => opens++)
            client.close()

            try
            {
                await delay(50)
                expect(opens).to.equal(0)
                expect(client.getCurrentReconnects()).to.equal(0)
                expect(client.isReconnecting()).to.equal(false)

                const opened = once(client, "open")
                client.connect()
                await opened
            }
            finally
            {
                client.close()
            }
        })

        it("should cancel a scheduled reconnect when closed", async function()
        {
            const client = new WebSocket(`ws://${host}:${port}/?socket_id=close-reconnect-test`, { reconnect_interval: 100 })
            let opens = 0
            client.on("open", () => opens++)

            try
            {
                await once(client, "open")
                const closed = once(client, "close")
                const socket = server.of("/").connected()["close-reconnect-test"]
                socket.terminate()
                await closed

                expect(client.isReconnecting()).to.equal(true)
                client.close()
                expect(client.isReconnecting()).to.equal(false)

                await delay(150)
                expect(opens).to.equal(1)
            }
            finally
            {
                client.close()
            }
        })

        it("should close a connection gracefully", function(done)
        {
            const client = new WebSocket("ws://" + host + ":" + port)

            client.on("open", function()
            {
                client.close()
                done()
            })
        })
    })

    describe("reconnection state methods", function()
    {
        it("should provide access to reconnection state", function()
        {
            const client = new WebSocket("ws://invalid:1234", {
                autoconnect: false,
                reconnect: true,
                max_reconnects: 3
            })

            expect(client.getCurrentReconnects()).to.equal(0)
            expect(client.getMaxReconnects()).to.equal(3)
            expect(client.isReconnecting()).to.equal(false)
            expect(client.willReconnect()).to.equal(true)
        })

        it("should update reconnection state during reconnect attempts", function(done)
        {
            const client = new WebSocket("ws://invalid:1234", {
                autoconnect: true,
                reconnect: true,
                max_reconnects: 2,
                reconnect_interval: 100
            })

            let maxReconnectsReachedFired = false

            client.on("max_reconnects_reached", function(code)
            {
                maxReconnectsReachedFired = true

                // Verify the client state when max reconnects is reached
                expect(client.getCurrentReconnects()).to.equal(2)
                expect(client.willReconnect()).to.equal(false)
                expect(code).to.be.a("number")
                done()
            })

            // Timeout as fallback
            setTimeout(() =>
            {
                if (!maxReconnectsReachedFired)
                {
                    done(new Error("max_reconnects_reached event was not fired"))
                }
            }, 1000)
        })

        for (const max_reconnects of [1, 3])
            it(`should make ${max_reconnects} reconnection attempt(s) before giving up`, async function()
            {
                let connections = 0
                const server = require("node:net").createServer((socket) =>
                {
                    connections++
                    socket.destroy()
                }).listen(0, "127.0.0.1")
                await once(server, "listening")

                const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`, {
                    max_reconnects,
                    reconnect_interval: 5,
                })
                await new Promise((resolve) => client.on("max_reconnects_reached", resolve))
                server.close()

                // the initial connection isn't a reconnection attempt
                expect(connections).to.equal(1 + max_reconnects)
                expect(client.getCurrentReconnects()).to.equal(max_reconnects)
                expect(client.willReconnect()).to.equal(false)
            })

        it("should not emit max_reconnects_reached when max_reconnects is 0", function(done)
        {
            const client = new WebSocket("ws://invalid:1234", {
                autoconnect: true,
                reconnect: true,
                max_reconnects: 0,
                reconnect_interval: 100
            })

            let maxReconnectsReachedFired = false

            client.on("max_reconnects_reached", function()
            {
                maxReconnectsReachedFired = true
            })

            // Wait and verify the event is not fired
            setTimeout(() =>
            {
                expect(maxReconnectsReachedFired).to.equal(false)
                expect(client.willReconnect()).to.equal(true)
                client.close()
                done()
            }, 300)
        })
    })
})

/** Runs a WebSocket server.
 * @param {Number} port - Listening port
 * @param {Number} host - Hostname
 * @return {WebSocketServer}
 */
function runServer(port, host)
{
    return new Promise((resolve, reject) =>
    {
        try
        {
            const wss = new WebSocketServer(
                {
                    host: host || SERVER_HOST,
                    port: port || SERVER_PORT
                })
            wss.on("listening", () => resolve(wss))
        }
        catch (error)
        {
            reject(error)
        }
    })
}
