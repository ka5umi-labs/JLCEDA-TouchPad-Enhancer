#include "bridge.h"
#include "peer.h"
#include <stdio.h>
#include <string.h>

// Winsock posts readiness to the same message loop as WM_INPUT. No worker
// thread, periodic heartbeat or unbounded queue for a slow renderer.
#ifndef BRIDGE_PORT
#define BRIDGE_PORT 47831
#endif
#define STRINGIFY_VALUE(v) #v
#define STRINGIFY(v) STRINGIFY_VALUE(v)
enum { MAX_PENDING = 8, HEADER_LIMIT = 4096 };
static HWND host;
static SOCKET listener = INVALID_SOCKET, stream = INVALID_SOCKET;
static bool dropping;
static char path[40];
static struct Request {
    SOCKET socket;
    ULONGLONG deadline;
    int used;
    char header[HEADER_LIMIT];
} requests[MAX_PENDING];

static void close_request(struct Request *r) {
    if (r->socket != INVALID_SOCKET) closesocket(r->socket);
    r->socket = INVALID_SOCKET;
    r->used = 0;
}

void bridge_drop(void) {
    if (stream != INVALID_SOCKET) {
        closesocket(stream);
        stream = INVALID_SOCKET;
        raw_listen(host, false);
    }
    dropping = false;
}

bool bridge_streaming(void) {
    return stream != INVALID_SOCKET && !dropping;
}

void bridge_emit(char kind, double x, double y) {
    if (!bridge_streaming()) return;
    char message[96];
    int n;
    if (kind == 'p') n = snprintf(message, sizeof(message), "data: p %.7g %.7g\n\n", x, y);
    else if (kind == 'z') n = snprintf(message, sizeof(message), "data: z %.7g\n\n", x);
    else n = snprintf(message, sizeof(message), "data: %c\n\n", kind);
    if (n <= 0 || n >= (int)sizeof(message) || send(stream, message, n, 0) != n) {
        // Don't release the HID buffers from inside the report parser.
        dropping = true;
        PostMessageW(host, BRIDGE_DROP, 0, 0);
    }
}

static void accept_request(void) {
    SOCKET client = accept(listener, NULL, NULL);
    if (client == INVALID_SOCKET) return;
    for (int i = 0; i < MAX_PENDING; ++i) {
        struct Request *r = &requests[i];
        if (r->socket != INVALID_SOCKET) continue;
        r->socket = client;
        r->deadline = GetTickCount64() + 4000;
        r->used = 0;
        if (WSAAsyncSelect(client, host, BRIDGE_SOCKET, FD_READ | FD_CLOSE) == SOCKET_ERROR) close_request(r);
        SetTimer(host, BRIDGE_TIMER, 1000, NULL);
        return;
    }
    closesocket(client);
}

static bool desktop_headers(const char *headers) {
    bool host_ok = false, origin_ok = false;
    const char *line = strstr(headers, "\r\n") + 2;
    while (*line && strncmp(line, "\r\n", 2)) {
        const char *end = strstr(line, "\r\n");
        const char *colon = memchr(line, ':', end - line);
        if (!colon || *line == ' ' || *line == '\t') return false;
        const char *value = colon + 1;
        while (value < end && (*value == ' ' || *value == '\t')) ++value;
        size_t length = (size_t)(end - value);
        if (colon - line == 4 && !_strnicmp(line, "Host", 4)) {
            const char expected[] = "127.0.0.1:" STRINGIFY(BRIDGE_PORT);
            if (host_ok || length != sizeof(expected) - 1 || memcmp(value, expected, length)) return false;
            host_ok = true;
        } else if (colon - line == 6 && !_strnicmp(line, "Origin", 6)) {
            // EDA 4.1.71 also sends the request target as Origin on loopback.
            // This exact origin still requires the EDA socket-owner check.
            static const char *const allowed[] = {"https://client", "https://pro.lceda.cn", "https://pro.easyeda.com",
                                                  "http://127.0.0.1:" STRINGIFY(BRIDGE_PORT)};
            if (origin_ok) return false;
            for (size_t i = 0; i < sizeof(allowed) / sizeof(*allowed); ++i) {
                if (length == strlen(allowed[i]) && !memcmp(value, allowed[i], length)) origin_ok = true;
            }
            if (!origin_ok) return false;
        }
        line = end + 2;
    }
    return host_ok && origin_ok;
}

static void read_request(struct Request *r) {
    int n = recv(r->socket, r->header + r->used, HEADER_LIMIT - 1 - r->used, 0);
    if (n < 0 && WSAGetLastError() == WSAEWOULDBLOCK) return;
    if (n <= 0) { close_request(r); return; }
    r->used += n;
    r->header[r->used] = 0;
    if (!strstr(r->header, "\r\n\r\n")) {
        if (r->used == HEADER_LIMIT - 1) close_request(r);
        return;
    }
    char method[8], uri[64], version[16];
    bool valid = sscanf(r->header, "%7s %63s %15s", method, uri, version) == 3 &&
                 !strcmp(version, "HTTP/1.1") && (!strcmp(method, "GET") || !strcmp(method, "OPTIONS"));
    if (valid && !strcmp(uri, "/v2/status")) {
        const char online[] = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\n"
            "Access-Control-Allow-Methods: GET\r\nAccess-Control-Allow-Private-Network: true\r\n"
            "Cache-Control: no-store\r\nConnection: close\r\n\r\n";
        send(r->socket, online, sizeof(online) - 1, 0);
        close_request(r);
        return;
    }
    bool desktop = valid && !strcmp(uri, "/v2/gestures") && desktop_headers(r->header) && is_eda_peer(r->socket);
    if (!valid || (!desktop && strcmp(uri, path))) {
        const char reject[] = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        send(r->socket, reject, sizeof(reject) - 1, 0);
        close_request(r);
        return;
    }
    if (!strcmp(method, "OPTIONS")) {
        const char options[] = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\n"
            "Access-Control-Allow-Methods: GET\r\nAccess-Control-Allow-Private-Network: true\r\nConnection: close\r\n\r\n";
        send(r->socket, options, sizeof(options) - 1, 0);
        close_request(r);
        return;
    }
    bridge_drop();
    if (!raw_listen(host, true)) { close_request(r); return; }
    stream = r->socket;
    r->socket = INVALID_SOCKET;
    BOOL yes = TRUE;
    setsockopt(stream, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof(yes));
    const char reply[] = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n"
        "Access-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n: touchpad-v1\n\n";
    if (send(stream, reply, sizeof(reply) - 1, 0) != sizeof(reply) - 1) bridge_drop();
}

void bridge_socket(SOCKET socket, LPARAM event) {
    int code = WSAGETSELECTEVENT(event);
    if (socket == listener) {
        if (code == FD_ACCEPT && !WSAGETSELECTERROR(event)) accept_request();
    } else if (socket == stream) {
        if (code == FD_CLOSE || code == FD_READ || WSAGETSELECTERROR(event)) bridge_drop();
    } else {
        for (int i = 0; i < MAX_PENDING; ++i) {
            if (requests[i].socket != socket) continue;
            if (code == FD_CLOSE || WSAGETSELECTERROR(event)) close_request(&requests[i]);
            else if (code == FD_READ) read_request(&requests[i]);
            break;
        }
    }
}

void bridge_expire(void) {
    bool pending = false;
    ULONGLONG now = GetTickCount64();
    for (int i = 0; i < MAX_PENDING; ++i) {
        if (requests[i].socket == INVALID_SOCKET) continue;
        if (now >= requests[i].deadline) close_request(&requests[i]);
        else pending = true;
    }
    if (!pending) KillTimer(host, BRIDGE_TIMER);
}

void bridge_stop(void) {
    bridge_drop();
    for (int i = 0; i < MAX_PENDING; ++i) close_request(&requests[i]);
    if (listener != INVALID_SOCKET) closesocket(listener);
    listener = INVALID_SOCKET;
    WSACleanup();
}

bool bridge_start(HWND window, const char *key) {
    host = window;
    snprintf(path, sizeof(path), "/v1/%s", key);
    for (int i = 0; i < MAX_PENDING; ++i) requests[i].socket = INVALID_SOCKET;
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa)) return false;
    listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(BRIDGE_PORT);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    BOOL exclusive = TRUE;
    if (listener == INVALID_SOCKET ||
        setsockopt(listener, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&exclusive, sizeof(exclusive)) ||
        bind(listener, (struct sockaddr *)&addr, sizeof(addr)) || listen(listener, MAX_PENDING) ||
        WSAAsyncSelect(listener, host, BRIDGE_SOCKET, FD_ACCEPT)) {
        bridge_stop();
        return false;
    }
    return true;
}
