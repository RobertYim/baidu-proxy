# Baidu Proxy

A lightweight HTTP proxy server built with [Bun](https://bun.sh) that tunnels traffic through Baidu's proxy service (`cloudnproxy.baidu.com`). Based on [Baidu-Direct-New.lua](https://raw.githubusercontent.com/vittary/ML/refs/heads/main/Baidu-Direct-New.lua),

This tool mimics the "Direct Write" handshake behavior of custom proxy clients (like Shadowrocket Lua scripts) to bypass firewall restrictions or disguise traffic.

## Features

-   **HTTP Injection/Spoofing**: Handshakes with a fake Host header (`153.3.236.22`) and custom auth tokens.
-   **Bun Runtime**: Fast, single-file implementation using Bun's native TCP and Socket APIs.
-   **Transparent Proxying**: Supports HTTP CONNECT tunneling (HTTPS).

## Prerequisites

-   [Bun](https://bun.sh) runtime installed.

## Usage

Run the proxy server:

```bash
bun proxy-server.ts --port=8000
```

### Command Line Options

-   `--port <number>`: Port to listen on (default: `8000`).

## Testing

You can use `curl` to verify connectivity. 

```bash
curl -v -x http://127.0.0.1:8000 https://ipinfo.io/json
```

**Expected Output:**
You should see a `200 Connection Established` and the JSON response from `ipinfo.io` showing a China-based IP address.

## How it Works

1.  Listens for incoming HTTP CONNECT requests.
2.  Connects to `cloudnproxy.baidu.com:443`.
3.  Sends a spoofed handshake:
    ```http
    CONNECT [Target]:[Port] HTTP/1.1
    Host: 153.3.236.22:443
    Proxy-Connection: Keep-Alive
    CNM
    X-T5-Auth: 683556433
    User-Agent: baiduboxapp
    ```
4.  Intercepts and swallows the initial handshake response from Baidu.
5.  Pipes the TCP stream between the client and Baidu.

## License

MIT
