#include "peer.h"
#include <iphlpapi.h>
#include <stdlib.h>
#include <wchar.h>

// Identify the process on the CLIENT side of this exact loopback connection.
// This lookup runs only at handshake, never in the HID report path.
static DWORD client_pid(SOCKET client) {
    struct sockaddr_in local, remote;
    int size = sizeof(local);
    if (getsockname(client, (struct sockaddr *)&local, &size) ||
        getpeername(client, (struct sockaddr *)&remote, &size)) return 0;
    DWORD bytes = 0, pid = 0;
    if (GetExtendedTcpTable(NULL, &bytes, FALSE, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0) != ERROR_INSUFFICIENT_BUFFER) return 0;
    for (int attempt = 0; attempt < 3; ++attempt) {
        MIB_TCPTABLE_OWNER_PID *table = malloc(bytes);
        if (!table) return 0;
        DWORD error = GetExtendedTcpTable(table, &bytes, FALSE, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
        if (error == NO_ERROR) {
            for (DWORD i = 0; i < table->dwNumEntries; ++i) {
                const MIB_TCPROW_OWNER_PID *row = &table->table[i];
                if (row->dwState == MIB_TCP_STATE_ESTAB &&
                    row->dwLocalAddr == remote.sin_addr.s_addr && row->dwLocalPort == remote.sin_port &&
                    row->dwRemoteAddr == local.sin_addr.s_addr && row->dwRemotePort == local.sin_port) {
                    pid = row->dwOwningPid;
                    break;
                }
            }
        }
        free(table);
        if (error != ERROR_INSUFFICIENT_BUFFER) break;
    }
    return pid;
}

static bool token_user(HANDLE process, TOKEN_USER *user, DWORD size) {
    HANDLE token;
    DWORD used;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return false;
    bool ok = GetTokenInformation(token, TokenUser, user, size, &used) != FALSE;
    CloseHandle(token);
    return ok;
}

bool is_eda_peer(SOCKET client) {
    DWORD pid = client_pid(client), their_session, our_session;
    if (!pid || !ProcessIdToSessionId(pid, &their_session) ||
        !ProcessIdToSessionId(GetCurrentProcessId(), &our_session) || their_session != our_session) return false;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return false;
    wchar_t image[1024];
    DWORD length = ARRAYSIZE(image);
    bool ok = QueryFullProcessImageNameW(process, 0, image, &length) != FALSE;
    const wchar_t *name = ok ? wcsrchr(image, L'\\') : NULL;
    ok = name && (!_wcsicmp(name + 1, L"lceda-pro.exe") || !_wcsicmp(name + 1, L"easyeda-pro.exe"));
    if (ok) {
        struct UserBuffer { TOKEN_USER user; BYTE sid[SECURITY_MAX_SID_SIZE]; } ours, theirs;
        ok = token_user(process, &theirs.user, sizeof(theirs)) &&
             token_user(GetCurrentProcess(), &ours.user, sizeof(ours)) &&
             EqualSid(theirs.user.User.Sid, ours.user.User.Sid);
    }
    CloseHandle(process);
    return ok;
}
