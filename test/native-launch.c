// Exercise Windows Shell resolution without claiming the user's real protocol.
#define LAUNCH_PROTOCOL L"jlceda-touchpad-fixture"
#include "../native/launch.c"
#include <shellapi.h>
#include <stdio.h>

int wmain(int argc, wchar_t **argv) {
    if (argc > 1) return argc == 2 && !wcscmp(argv[1], L"--wake") ? 42 : 1;
    HKEY existing;
    LONG error = RegOpenKeyExW(HKEY_CURRENT_USER, scheme, 0, KEY_READ, &existing);
    if (error == ERROR_SUCCESS) RegCloseKey(existing);
    if (error != ERROR_FILE_NOT_FOUND) {
        fputs("Test protocol is unavailable or already registered\n", stderr);
        return 1;
    }
    if (!launch_register(true)) {
        fputs("Test protocol registration failed\n", stderr);
        return 1;
    }
    SHELLEXECUTEINFOW shell = {.cbSize = sizeof(shell),
        .fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        .lpVerb = L"open", .lpFile = LAUNCH_PROTOCOL L"://start/unused?ignored=yes", .nShow = SW_HIDE};
    DWORD status = 0;
    bool ok = launch_registered() && ShellExecuteExW(&shell) && shell.hProcess;
    if (ok) {
        ok = WaitForSingleObject(shell.hProcess, 5000) == WAIT_OBJECT_0 &&
             GetExitCodeProcess(shell.hProcess, &status) && status == 42;
        CloseHandle(shell.hProcess);
    }
    if (!launch_register(false) || launch_registered() || !ok) {
        fprintf(stderr, "Test protocol launch or cleanup failed (exit %lu)\n", status);
        return 1;
    }
    puts("Windows protocol registered, launched with fixed --wake switch, and unregistered");
    return 0;
}
