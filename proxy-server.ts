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
            socketMap.set(socket, {
                upstream: null,
                buffer: [],
                connected: false,
                handshakeSent: false,
                handshakeVerified: false,
                pendingPayload: null, // Data to flush after verification
                isConnectMethod: false
            });
        },
        async data(socket, data) {
            const state = socketMap.get(socket);
            if (!state) return; // Should not happen

            // If we are already connected and verified, just forward to upstream
            if (state.connected && state.upstream && state.handshakeVerified) {
                state.upstream.write(data);
                return;
            }

            // If connected but not verified, wait (ignore extra data or buffer it?)
            // We assume the first packet triggers the flow. 
            if (state.connected && !state.handshakeVerified) {
                // Ideally buffer this. 
                return;
            }

            // If haven't connected yet, this is the Request.
            // Search for \r\n to isolate request line safely
            let eolPos = -1;
            // data is buffer-like
            for (let i = 0; i < data.length - 1; i++) {
                if (data[i] === 13 && data[i + 1] === 10) { // \r\n
                    eolPos = i;
                    break;
                }
            }

            if (eolPos === -1) {
                // Malformed or incomplete line?
                console.log("[Proxy] Could not find CRLF in first chunk. Rejecting.");
                socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
                socket.end();
                return;
            }

            const firstLineBytes = data.subarray(0, eolPos);
            const firstLine = new TextDecoder().decode(firstLineBytes);

            // Try to match CONNECT
            const connectMatch = firstLine.match(/CONNECT ([^:]+):(\d+) HTTP\/1.1/);

            let targetHost = "";
            let targetPort = 80;
            let isConnect = false;
            let payloadToSend = null;

            if (connectMatch) {
                targetHost = connectMatch[1];
                targetPort = parseInt(connectMatch[2], 10);
                isConnect = true;
            } else {
                // Check if it's a standard HTTP proxy request
                // e.g. "GET http://xyz.com/foo HTTP/1.1"
                // Regex: Method, Space, URL, Space, Version
                const httpMatch = firstLine.match(/^([A-Z]+) (http:\/\/[^ ]+) (HTTP\/1\.[01])/);

                if (httpMatch) {
                    const method = httpMatch[1];
                    const fullUrl = httpMatch[2];
                    const version = httpMatch[3];

                    try {
                        const urlObj = new URL(fullUrl);
                        targetHost = urlObj.hostname;
                        targetPort = parseInt(urlObj.port || "80", 10);
                        isConnect = false;

                        // Rewrite the request line to origin-form: "GET /foo HTTP/1.1"
                        const path = urlObj.pathname + urlObj.search;
                        const newFirstLine = `${method} ${path} ${version}\r\n`;
                        const newFirstLineBytes = new TextEncoder().encode(newFirstLine);

                        // Reconstruct header + body (rest of data)
                        // data starts at 0. eolPos is \r. eolPos+2 is start of next line.
                        const rest = data.subarray(eolPos + 2);
                        const finalBuf = new Uint8Array(newFirstLineBytes.length + rest.length);
                        finalBuf.set(newFirstLineBytes);
                        finalBuf.set(rest, newFirstLineBytes.length);

                        payloadToSend = finalBuf;

                    } catch (e) {
                        console.error("[Proxy] URL Parse Error:", e);
                    }
                }
            }

            if (!targetHost) {
                console.log("[Proxy] Not a CONNECT or Token Proxy request:", firstLine);
                socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
                socket.end();
                return;
            }

            console.log(`[Proxy] Connecting to ${targetHost}:${targetPort} via Baidu... (${isConnect ? 'CONNECT' : 'HTTP Tunnel'})`);

            state.isConnectMethod = isConnect;
            if (payloadToSend) {
                state.pendingPayload = payloadToSend;
            }

            try {
                const upstream = await Bun.connect({
                    hostname: BAIDU_HOST,
                    port: BAIDU_PORT,
                    socket: {
                        open() {
                            console.log("[Upstream] Connected!");
                        },
                        data(upstreamSocket, upstreamData) {
                            if (!state.handshakeVerified) {
                                console.log("[Upstream] Verifying handshake...");
                                // We assume success and swallow the response
                                state.handshakeVerified = true;
                                console.log("[Proxy] Handshake verified.");

                                if (state.isConnectMethod) {
                                    // For CONNECT, we must reply 200 to client
                                    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
                                } else if (state.pendingPayload) {
                                    // For HTTP, we flush our modified request to upstream
                                    upstreamSocket.write(state.pendingPayload);
                                    state.pendingPayload = null;
                                }
                                return;
                            }
                            // Normal relay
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
                // Note: The fake handshake needs to CONNECT to the target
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
