#include "launch.h"
#include <wchar.h>

#ifndef LAUNCH_PROTOCOL
#define LAUNCH_PROTOCOL L"jlceda-touchpad"
#endif
static const wchar_t scheme[] = L"Software\\Classes\\" LAUNCH_PROTOCOL;
static const wchar_t owner[] = L"6fbd1fce148f4239980478b637668ee8";

static bool set_string(HKEY key, const wchar_t *name, const wchar_t *value) {
    return RegSetValueExW(key, name, 0, REG_SZ, (const BYTE *)value,
                          (DWORD)((wcslen(value) + 1) * sizeof(*value))) == ERROR_SUCCESS;
}

static bool owns(HKEY key) {
    wchar_t stored[ARRAYSIZE(owner)];
    DWORD size = sizeof(stored);
    return RegGetValueW(key, NULL, L"Owner", RRF_RT_REG_SZ, NULL, stored, &size) == ERROR_SUCCESS &&
           !wcscmp(stored, owner);
}

static bool command_line(wchar_t *command, DWORD capacity) {
    static const wchar_t suffix[] = L"\" --wake";
    if (capacity <= 1 + ARRAYSIZE(suffix)) return false;
    command[0] = L'"';
    DWORD available = capacity - 1 - ARRAYSIZE(suffix);
    DWORD n = GetModuleFileNameW(NULL, command + 1, available);
    if (!n || n >= available) return false;
    memcpy(command + 1 + n, suffix, sizeof(suffix));
    return true;
}

bool launch_registered(void) {
    wchar_t expected[2100], actual[2100];
    DWORD size = sizeof(actual);
    HKEY key;
    if (!command_line(expected, ARRAYSIZE(expected)) ||
        RegOpenKeyExW(HKEY_CURRENT_USER, scheme, 0, KEY_READ, &key) != ERROR_SUCCESS) return false;
    bool ok = owns(key) && RegGetValueW(key, L"shell\\open\\command", NULL, RRF_RT_REG_SZ,
                                        NULL, actual, &size) == ERROR_SUCCESS && !_wcsicmp(expected, actual);
    RegCloseKey(key);
    return ok;
}

bool launch_register(bool enable) {
    if (!enable) {
        return launch_registered() && RegDeleteTreeW(HKEY_CURRENT_USER, scheme) == ERROR_SUCCESS;
    }
    wchar_t command[2100];
    HKEY key, open_command;
    DWORD disposition;
    if (!command_line(command, ARRAYSIZE(command)) ||
        RegCreateKeyExW(HKEY_CURRENT_USER, scheme, 0, NULL, 0, KEY_READ | KEY_WRITE,
                        NULL, &key, &disposition) != ERROR_SUCCESS) return false;
    bool created = disposition == REG_CREATED_NEW_KEY;
    bool ok = (created ? set_string(key, L"Owner", owner) : owns(key)) &&
              set_string(key, NULL, L"URL:JLCEDA TouchPad Enhancer") &&
              set_string(key, L"URL Protocol", L"");
    if (ok) {
        ok = RegCreateKeyExW(key, L"shell\\open\\command", 0, NULL, 0, KEY_SET_VALUE,
                            NULL, &open_command, NULL) == ERROR_SUCCESS;
        if (ok) {
            // Windows can only start this EXE with a fixed switch. No URL data
            // is interpreted as a path, command, pairing secret or argument.
            ok = set_string(open_command, NULL, command);
            RegCloseKey(open_command);
        }
    }
    RegCloseKey(key);
    if (!ok && created) RegDeleteTreeW(HKEY_CURRENT_USER, scheme);
    return ok;
}

void launch_offer(HWND window) {
    HKEY settings;
    if (launch_registered() || RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\JLCEDA TouchPad Enhancer", 0,
                                              KEY_QUERY_VALUE | KEY_SET_VALUE, &settings) != ERROR_SUCCESS) return;
    DWORD seen = 0, size = sizeof(seen);
    RegGetValueW(settings, NULL, L"LaunchPromptSeen", RRF_RT_REG_DWORD, NULL, &seen, &size);
    if (!seen) {
        int answer = MessageBoxW(window, L"允许 EDA 在需要原始触点时启动此助手吗？\n\n"
            L"将为当前 Windows 用户注册启动链接。可在托盘菜单中随时取消。", L"EDA 触控板助手", MB_YESNO | MB_ICONQUESTION);
        if (answer == IDYES && !launch_register(true)) {
            MessageBoxW(window, L"启动关联未能保存，可在托盘菜单中重试。", L"EDA 触控板助手", MB_ICONWARNING);
        }
        seen = 1;
        RegSetValueExW(settings, L"LaunchPromptSeen", 0, REG_DWORD, (BYTE *)&seen, sizeof(seen));
    }
    RegCloseKey(settings);
}
