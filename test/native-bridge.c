/* Headless fixture. Exercise the real loopback listener and its Raw Input
 * registration, but feed deterministic frames in place of physical input. */
#include "../native/bridge.h"
#include <bcrypt.h>
#include <stdio.h>

static LRESULT CALLBACK procedure(HWND window, UINT msg, WPARAM w, LPARAM l) {
    if (msg == BRIDGE_SOCKET) {
        bool previously_open = bridge_streaming();
        bridge_socket((SOCKET)w, l);
        if (!previously_open && bridge_streaming()) {
            Gesture g = {0};
            Contact f[2] = {{1, 0, 0, true, true}, {2, 50, 0, true, true}};
            gesture_report(&g, 2, 0, f, 2, false, bridge_emit);
            f[0].y = f[1].y = 0.5;
            gesture_report(&g, 2, 1, f, 2, false, bridge_emit);
            f[0].x += 0.125; f[1].x += 0.125;
            gesture_report(&g, 2, 2, f, 2, false, bridge_emit);
            gesture_report(&g, 0, 3, f, 2, false, bridge_emit);
        }
        return 0;
    }
    if (msg == WM_TIMER) { bridge_expire(); return 0; }
    if (msg == BRIDGE_DROP && !bridge_streaming()) { bridge_drop(); return 0; }
    return DefWindowProcW(window, msg, w, l);
}

int main(void) {
    HINSTANCE instance = GetModuleHandleW(NULL);
    WNDCLASSW wc = {.lpfnWndProc = procedure, .hInstance = instance, .lpszClassName = L"TouchpadTest"};
    if (!RegisterClassW(&wc)) return 1;
    HWND window = CreateWindowExW(0, wc.lpszClassName, NULL, 0, 0, 0, 0, 0, HWND_MESSAGE, NULL, instance, NULL);
    BYTE bytes[16];
    if (BCryptGenRandom(NULL, bytes, sizeof(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG)) return 1;
    char key[33];
    for (unsigned i = 0; i < sizeof(bytes); ++i) snprintf(key + i * 2, 3, "%02x", bytes[i]);
    if (!window || !bridge_start(window, key)) return 1;
    puts(key);
    fflush(stdout);
    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) DispatchMessageW(&msg);
    bridge_stop();
    return 0;
}
