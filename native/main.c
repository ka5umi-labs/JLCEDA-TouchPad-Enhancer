#include "bridge.h"
#include "launch.h"
#include <bcrypt.h>
#include <shellapi.h>
#include <stdio.h>

static char key[33];
static NOTIFYICONDATAW tray;
static UINT taskbar_created;
enum { TRAY_EVENT = WM_APP + 3, COPY_KEY = 1, EXIT_HELPER = 2, TOGGLE_LAUNCH = 3 };

static bool load_key(void) {
    HKEY settings;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, L"Software\\JLCEDA TouchPad Enhancer", 0, NULL, 0,
                        KEY_QUERY_VALUE | KEY_SET_VALUE, NULL, &settings, NULL) != ERROR_SUCCESS) return false;
    BYTE bytes[16];
    DWORD size = sizeof(bytes), type = 0;
    bool ok = RegQueryValueExW(settings, L"PairingKey", NULL, &type, bytes, &size) == ERROR_SUCCESS &&
              type == REG_BINARY && size == sizeof(bytes);
    if (!ok) {
        ok = BCryptGenRandom(NULL, bytes, sizeof(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0 &&
            RegSetValueExW(settings, L"PairingKey", 0, REG_BINARY, bytes, sizeof(bytes)) == ERROR_SUCCESS;
    }
    RegCloseKey(settings);
    if (ok) for (unsigned i = 0; i < sizeof(bytes); ++i) snprintf(key + i * 2, 3, "%02x", bytes[i]);
    return ok;
}

static void copy_key(HWND window) {
    if (!OpenClipboard(window)) return;
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, sizeof(key));
    void *data = memory ? GlobalLock(memory) : NULL;
    if (data) {
        memcpy(data, key, sizeof(key));
        GlobalUnlock(memory);
        if (EmptyClipboard() && SetClipboardData(CF_TEXT, memory)) memory = NULL;
    }
    if (memory) GlobalFree(memory);
    CloseClipboard();
}

static LRESULT CALLBACK window_proc(HWND window, UINT msg, WPARAM w, LPARAM l) {
    if (taskbar_created && msg == taskbar_created) {
        Shell_NotifyIconW(NIM_ADD, &tray);
        return 0;
    }
    switch (msg) {
    case WM_INPUT:
        if (bridge_streaming()) raw_input((HRAWINPUT)l, bridge_emit);
        break; /* DefWindowProc releases foreground input resources */
    case WM_INPUT_DEVICE_CHANGE:
        if (w == GIDC_REMOVAL) raw_removed((HANDLE)l, bridge_emit);
        return 0;
    case BRIDGE_SOCKET: bridge_socket((SOCKET)w, l); return 0;
    case BRIDGE_DROP: if (!bridge_streaming()) bridge_drop(); return 0;
    case WM_TIMER: if (w == BRIDGE_TIMER) bridge_expire(); return 0;
    case TRAY_EVENT:
        if (l == WM_RBUTTONUP || l == WM_LBUTTONUP) {
            POINT point;
            GetCursorPos(&point);
            HMENU menu = CreatePopupMenu();
            bool registered = launch_registered();
            AppendMenuW(menu, MF_STRING, TOGGLE_LAUNCH, registered ? L"取消 EDA 启动关联" : L"允许 EDA 启动助手");
            AppendMenuW(menu, MF_STRING, COPY_KEY, L"复制兼容配对码");
            AppendMenuW(menu, MF_STRING, EXIT_HELPER, L"退出触控板助手");
            SetForegroundWindow(window);
            int action = TrackPopupMenu(menu, TPM_RIGHTBUTTON | TPM_RETURNCMD,
                                        point.x, point.y, 0, window, NULL);
            DestroyMenu(menu);
            PostMessageW(window, WM_NULL, 0, 0);
            if (action == COPY_KEY) copy_key(window);
            if (action == TOGGLE_LAUNCH && !launch_register(!registered))
                MessageBoxW(window, L"未能修改启动关联。", L"EDA 触控板助手", MB_ICONWARNING);
            if (action == EXIT_HELPER) PostMessageW(window, WM_CLOSE, 0, 0);
        }
        return 0;
    case WM_DESTROY:
        Shell_NotifyIconW(NIM_DELETE, &tray);
        bridge_stop();
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(window, msg, w, l);
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE prior, PWSTR args, int show) {
    (void)prior; (void)show;
    bool wake = !wcsncmp(args, L"--wake", 6) && (!args[6] || args[6] == L' ');
    const wchar_t *title = L"嘉立创 EDA 触控板助手";
    HANDLE single = CreateMutexW(NULL, FALSE, L"Local\\JlcedaTouchpadHelperV1");
    if (!single || GetLastError() == ERROR_ALREADY_EXISTS) {
        if (!wake) MessageBoxW(NULL, L"请从系统托盘打开已运行的触控板助手。", title, MB_ICONINFORMATION);
        return single && wake ? 0 : 1;
    }
    WNDCLASSW wc = {.lpfnWndProc = window_proc, .hInstance = instance, .lpszClassName = L"JlcedaRawTouchpadV1"};
    if (!RegisterClassW(&wc)) return 1;
    HWND window = CreateWindowExW(0, wc.lpszClassName, title, 0, 0, 0, 0, 0, NULL, NULL, instance, NULL);
    if (!window || !load_key() || !bridge_start(window, key)) {
        if (!wake) MessageBoxW(NULL, L"启动失败。请检查托盘中是否已有助手，以及本机端口 47831 是否被占用。", title, MB_ICONERROR);
        return 1;
    }
    tray.cbSize = sizeof(tray);
    tray.hWnd = window;
    tray.uID = 1;
    tray.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE;
    tray.uCallbackMessage = TRAY_EVENT;
    tray.hIcon = LoadIconW(NULL, IDI_APPLICATION);
    lstrcpynW(tray.szTip, title, ARRAYSIZE(tray.szTip));
    taskbar_created = RegisterWindowMessageW(L"TaskbarCreated");
    if (!Shell_NotifyIconW(NIM_ADD, &tray)) { DestroyWindow(window); return 1; }
    if (!wake) launch_offer(window);
    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    CloseHandle(single);
    return 0;
}
