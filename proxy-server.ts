import { parseArgs } from "util";

const args = parseArgs({
    args: Bun.argv,
    options: {
        port: {
            type: "string",
            default: "8000",
        },
    },
    strict: true,
    allowPositionals: true,
});

const PORT = parseInt(args.values.port as string, 10);
const BAIDU_HOST = "cloudnproxy.baidu.com";
const BAIDU_PORT = 443;

console.log(`Starting proxy server on port ${PORT}...`);

// Map to store upstream sockets for each client socket
const socketMap = new Map<any, any>();

Bun.listen({
    hostname: "0.0.0.0",
    port: PORT,
    socket: {
        async open(socket) {
            // Initialize state for this client
            socketMap.set(socket, { upstream: null, buffer: [], connected: false, handshakeSent: false });
        },
        async data(socket, data) {
            const state = socketMap.get(socket);
            if (!state) return; // Should not happen

            // If we are already connected and piping, just forward to upstream
            if (state.connected && state.upstream) {
                state.upstream.write(data);
                return;
            }

            // If haven't connected yet, this must be the CONNECT request
            const requestStr = new TextDecoder().decode(data);
            const firstLine = requestStr.split("\r\n")[0];
            const match = firstLine.match(/CONNECT ([^:]+):(\d+) HTTP\/1.1/);

            if (match) {
                const targetHost = match[1];
                const targetPort = parseInt(match[2], 10);

                console.log(`[Proxy] Connecting to ${targetHost}:${targetPort} via Baidu...`);

                try {
                    const upstream = await Bun.connect({
                        hostname: BAIDU_HOST,
                        port: BAIDU_PORT,
                        socket: {
                            open() {
                                console.log("[Upstream] Connected!");
                            },
                            data(upstreamSocket, upstreamData) {
                                // If we haven't verified handshake yet
                                if (!state.handshakeVerified) {
                                    console.log("[Upstream] Verifying handshake...");
                                    // This data should be the response to our fake handshake
                                    // The Lua script ignores the content ("swallows" it) and treats it as success
                                    // Then it expects subsequent reads to be real data.

                                    // In reality, we should check if it's 200 OK, but Lua script is blind.
                                    // We just assume the first chunk of data IS the handshake response.

                                    // Now we mark as verified
                                    state.handshakeVerified = true;

                                    console.log("[Proxy] Handshake verified. Sending 200 to client.");
                                    // Send 200 to Client
                                    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

                                    // Note: If upstream sent *more* than just the headers (unlikely for CONNECT response), 
                                    // we might lose data if we drop the whole chunk. 
                                    // But for CONNECT, usually it's just headers.
                                    return;
                                }

                                // Normal data relay
                                socket.write(upstreamData);
                            },
                            close() {
                                console.log("[Upstream] Closed");
                                socket.end();
                            },
                            error(err) {
                                console.error("[Upstream] Error:", err);
                                socket.end();
                            }
                        },
                    });

                    state.upstream = upstream;
                    state.connected = true;

                    // Send Fake Handshake to Baidu
                    const handshake =
                        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
                        `Host: 153.3.236.22:443\r\n` +
                        `Proxy-Connection: Keep-Alive\r\n` +
                        `CNM\r\n` +
                        `X-T5-Auth: 683556433\r\n` +
                        `User-Agent: baiduboxapp\r\n\r\n`;

                    upstream.write(handshake);

                } catch (err) {
                    console.error(`[Proxy] Upstream connect failed: ${err}`);
                    socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
                    socket.end();
                }
            } else {
                // Not a CONNECT request
                socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
                socket.end();
            }
        },
        close(socket) {
            const state = socketMap.get(socket);
            if (state && state.upstream) {
                state.upstream.end();
            }
            socketMap.delete(socket);
        },
        error(socket, err) {
            console.error("[Client] Error:", err);
            const state = socketMap.get(socket);
            if (state && state.upstream) {
                state.upstream.end();
            }
            socketMap.delete(socket);
        }
    },
});
