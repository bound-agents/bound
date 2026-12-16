// bound-service.exe: Windows SCM host for `bound supervise`.
//
//   bound-service.exe --exec <bound.exe> --config-dir <configDir> [--service-name Bound]
//
// SCM runs this as NT SERVICE\Bound. It spawns `<exec> supervise --config-dir
// <configDir>` inside a kill-on-close job, logs to <dataDir>\service.log, and
// turns SCM stop/shutdown into <dataDir>\service.stop, which the supervisor
// polls. A non-zero supervisor exit is reported as a service-specific error so
// the SCM failure actions restart the service. The one exception is
// kRelaunchExitCode (#764): the supervisor drained its daemon so an upgrade can
// replace it, and the helper starts `<exec> supervise` again in the same job and
// service process. Every supervisor it starts gets BOUND_SERVICE_RELAUNCH=1, so
// a supervisor only advertises `reexec` under a helper that relaunches it.

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <cstdio>
#include <string>

namespace {

std::wstring g_exec;
std::wstring g_configDir;
std::wstring g_serviceName = L"Bound";
std::wstring g_stopFile;

// Must match SUPERVISOR_RELAUNCH_EXIT_CODE in packages/cli/src/commands/service/exit-codes.ts.
constexpr DWORD kRelaunchExitCode = 76;
// More relaunches than this inside kRelaunchWindowMs is a loop, not an upgrade.
constexpr int kRelaunchLimit = 5;
constexpr ULONGLONG kRelaunchWindowMs = 60000;

SERVICE_STATUS_HANDLE g_statusHandle = nullptr;
SERVICE_STATUS g_status = {};
HANDLE g_stopEvent = nullptr;
DWORD g_checkPoint = 1;
// Guards g_status/g_checkPoint: ControlHandler runs on the dispatcher thread, ServiceMain on its own.
CRITICAL_SECTION g_statusLock;

void ReportStatus(DWORD state, DWORD win32Exit, DWORD specificExit, DWORD waitHint) {
	EnterCriticalSection(&g_statusLock);
	g_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
	g_status.dwCurrentState = state;
	g_status.dwWin32ExitCode = win32Exit;
	g_status.dwServiceSpecificExitCode = specificExit;
	g_status.dwWaitHint = waitHint;
	g_status.dwControlsAccepted =
		state == SERVICE_RUNNING ? (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN) : 0;
	g_status.dwCheckPoint =
		(state == SERVICE_RUNNING || state == SERVICE_STOPPED) ? 0 : g_checkPoint++;
	if (g_statusHandle) SetServiceStatus(g_statusHandle, &g_status);
	LeaveCriticalSection(&g_statusLock);
}

DWORD CurrentState() {
	EnterCriticalSection(&g_statusLock);
	const DWORD state = g_status.dwCurrentState;
	LeaveCriticalSection(&g_statusLock);
	return state;
}

std::wstring DirName(const std::wstring& path) {
	std::wstring trimmed = path;
	while (trimmed.size() > 3 && (trimmed.back() == L'\\' || trimmed.back() == L'/')) {
		trimmed.pop_back();
	}
	const size_t slash = trimmed.find_last_of(L"\\/");
	if (slash == std::wstring::npos) return L".";
	if (slash == 2 && trimmed[1] == L':') return trimmed.substr(0, 3);
	return trimmed.substr(0, slash);
}

// Quotes one argument per CommandLineToArgvW rules: backslashes before a quote
// (embedded or the closing one) are doubled, so `C:\foo\` stays `C:\foo\`.
std::wstring Quote(const std::wstring& arg) {
	std::wstring out = L"\"";
	size_t slashes = 0;
	for (const wchar_t ch : arg) {
		if (ch == L'\\') {
			++slashes;
			continue;
		}
		if (ch == L'"') out.append(slashes * 2 + 1, L'\\');
		else out.append(slashes, L'\\');
		slashes = 0;
		out.push_back(ch);
	}
	out.append(slashes * 2, L'\\');
	out.push_back(L'"');
	return out;
}

void AppendLogLine(const std::wstring& logPath, const std::string& line) {
	HANDLE file = CreateFileW(logPath.c_str(), FILE_APPEND_DATA | SYNCHRONIZE,
		FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
		OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
	if (file == INVALID_HANDLE_VALUE) return;
	SYSTEMTIME st = {};
	GetSystemTime(&st);
	char prefix[64];
	const int n = std::snprintf(prefix, sizeof(prefix),
		"[%04u-%02u-%02uT%02u:%02u:%02u.%03uZ] [bound-service] ",
		st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
	std::string full = (n > 0 ? std::string(prefix, static_cast<size_t>(n)) : "[bound-service] ")
		+ line + "\r\n";
	DWORD written = 0;
	WriteFile(file, full.data(), static_cast<DWORD>(full.size()), &written, nullptr);
	CloseHandle(file);
}

std::string WideToUtf8(const std::wstring& w) {
	if (w.empty()) return {};
	const int len = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()),
		nullptr, 0, nullptr, nullptr);
	if (len <= 0) return {};
	std::string out(static_cast<size_t>(len), '\0');
	WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()),
		&out[0], len, nullptr, nullptr);
	return out;
}

void WriteStopFile() {
	HANDLE file = CreateFileW(g_stopFile.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
		CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
	if (file == INVALID_HANDLE_VALUE) return;
	const char body[] = "stop\n";
	DWORD written = 0;
	WriteFile(file, body, static_cast<DWORD>(sizeof(body) - 1), &written, nullptr);
	CloseHandle(file);
}

DWORD WINAPI ControlHandler(DWORD control, DWORD, LPVOID, LPVOID) {
	switch (control) {
	case SERVICE_CONTROL_STOP:
	case SERVICE_CONTROL_SHUTDOWN:
		if (CurrentState() == SERVICE_RUNNING) {
			ReportStatus(SERVICE_STOP_PENDING, NO_ERROR, 0, 45000);
			WriteStopFile();
			SetEvent(g_stopEvent);
		}
		return NO_ERROR;
	case SERVICE_CONTROL_INTERROGATE:
		EnterCriticalSection(&g_statusLock);
		if (g_statusHandle) SetServiceStatus(g_statusHandle, &g_status);
		LeaveCriticalSection(&g_statusLock);
		return NO_ERROR;
	default:
		return ERROR_CALL_NOT_IMPLEMENTED;
	}
}

void WINAPI ServiceMain(DWORD, LPWSTR*) {
	g_statusHandle =
		RegisterServiceCtrlHandlerExW(g_serviceName.c_str(), ControlHandler, nullptr);
	if (!g_statusHandle) return;
	ReportStatus(SERVICE_START_PENDING, NO_ERROR, 0, 10000);

	const std::wstring workDir = DirName(g_configDir);
	const std::wstring dataDir = workDir + L"\\data";
	const std::wstring serviceLog = dataDir + L"\\service.log";
	g_stopFile = dataDir + L"\\service.stop";
	CreateDirectoryW(dataDir.c_str(), nullptr);
	DeleteFileW(g_stopFile.c_str());

	g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
	SetEnvironmentVariableW(L"BOUND_SERVICE_RELAUNCH", L"1");

	std::wstring cmd =
		Quote(g_exec) + L" supervise --config-dir " + Quote(g_configDir);

	HANDLE job = CreateJobObjectW(nullptr, nullptr);
	if (job) {
		JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
		limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
		SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
	}

	ULONGLONG relaunchTimes[kRelaunchLimit + 1] = {};
	int relaunches = 0;
	bool running = false;
	for (;;) {
		AppendLogLine(serviceLog, "starting: " + WideToUtf8(cmd) + " (cwd=" + WideToUtf8(workDir) + ")");

		SECURITY_ATTRIBUTES inherit = {sizeof(inherit), nullptr, TRUE};
		HANDLE log = CreateFileW(serviceLog.c_str(),
			FILE_APPEND_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &inherit,
			OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
		const DWORD logErr = log == INVALID_HANDLE_VALUE ? GetLastError() : 0;
		HANDLE nul = CreateFileW(L"NUL", GENERIC_READ | SYNCHRONIZE,
			FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit,
			OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);

		STARTUPINFOW si = {};
		si.cb = sizeof(si);
		if (log != INVALID_HANDLE_VALUE && nul != INVALID_HANDLE_VALUE) {
			si.dwFlags = STARTF_USESTDHANDLES;
			si.hStdInput = nul;
			si.hStdOutput = log;
			si.hStdError = log;
		} else {
			AppendLogLine(serviceLog, "warning: stdio redirect unavailable (logErr=" + std::to_string(logErr) + ")");
		}
		PROCESS_INFORMATION pi = {};
		std::wstring cmdLine = cmd;  // CreateProcessW may modify its command-line buffer.
		const BOOL spawned = CreateProcessW(g_exec.c_str(), &cmdLine[0], nullptr, nullptr, TRUE,
			CREATE_NO_WINDOW | CREATE_SUSPENDED, nullptr, workDir.c_str(), &si, &pi);
		if (log != INVALID_HANDLE_VALUE) CloseHandle(log);
		if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
		if (!spawned) {
			const DWORD error = GetLastError();
			AppendLogLine(serviceLog, "CreateProcessW failed with Win32 error " + std::to_string(error));
			if (job) CloseHandle(job);
			ReportStatus(SERVICE_STOPPED, error, 0, 0);
			return;
		}
		if (job) AssignProcessToJobObject(job, pi.hProcess);
		ResumeThread(pi.hThread);
		CloseHandle(pi.hThread);
		AppendLogLine(serviceLog, "spawned supervisor pid " + std::to_string(pi.dwProcessId));
		if (!running) {
			ReportStatus(SERVICE_RUNNING, NO_ERROR, 0, 0);
			running = true;
		}

		HANDLE waits[2] = {pi.hProcess, g_stopEvent};
		const DWORD which = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
		DWORD exitCode = 0;
		if (which == WAIT_OBJECT_0 + 1) {
			AppendLogLine(serviceLog, "stop requested; waiting up to 40s for supervisor pid " + std::to_string(pi.dwProcessId));
			// Stop requested: give the supervisor up to 40s to stop the daemon.
			for (int i = 0; i < 40; ++i) {
				if (WaitForSingleObject(pi.hProcess, 1000) == WAIT_OBJECT_0) break;
				ReportStatus(SERVICE_STOP_PENDING, NO_ERROR, 0, 45000);
			}
			if (WaitForSingleObject(pi.hProcess, 0) != WAIT_OBJECT_0) {
				AppendLogLine(serviceLog, "supervisor did not exit within 40s; terminating job");
				if (job) TerminateJobObject(job, 1);
				else TerminateProcess(pi.hProcess, 1);
				WaitForSingleObject(pi.hProcess, 5000);
			}
			CloseHandle(pi.hProcess);
			if (job) CloseHandle(job);
			DeleteFileW(g_stopFile.c_str());
			AppendLogLine(serviceLog, "stopped");
			ReportStatus(SERVICE_STOPPED, NO_ERROR, 0, 0);
			return;
		}
		GetExitCodeProcess(pi.hProcess, &exitCode);
		CloseHandle(pi.hProcess);
		AppendLogLine(serviceLog, "supervisor exited with code " + std::to_string(exitCode));

		if (exitCode == kRelaunchExitCode && WaitForSingleObject(g_stopEvent, 0) != WAIT_OBJECT_0) {
			// #764: the job stays open, so a detached upgrade child in it keeps running.
			const ULONGLONG now = GetTickCount64();
			int kept = 0;
			for (int i = 0; i < relaunches; ++i) {
				if (now - relaunchTimes[i] <= kRelaunchWindowMs) relaunchTimes[kept++] = relaunchTimes[i];
			}
			relaunches = kept;
			if (relaunches < kRelaunchLimit) {
				relaunchTimes[relaunches++] = now;
				AppendLogLine(serviceLog, "supervisor asked to be relaunched; starting it again");
				continue;
			}
			AppendLogLine(serviceLog, "supervisor asked to be relaunched more than " +
				std::to_string(kRelaunchLimit) + " times within 60s; giving up");
		}
		if (job) CloseHandle(job);
		if (exitCode == 0) ReportStatus(SERVICE_STOPPED, NO_ERROR, 0, 0);
		else ReportStatus(SERVICE_STOPPED, ERROR_SERVICE_SPECIFIC_ERROR, exitCode, 0);
		return;
	}
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
	for (int i = 1; i + 1 < argc; ++i) {
		const std::wstring flag = argv[i];
		if (flag == L"--exec") g_exec = argv[++i];
		else if (flag == L"--config-dir") g_configDir = argv[++i];
		else if (flag == L"--service-name") g_serviceName = argv[++i];
	}
	if (g_exec.empty() || g_configDir.empty()) {
		fwprintf(stderr,
			L"usage: bound-service.exe --exec <bound.exe> --config-dir <dir> [--service-name Bound]\n");
		return 2;
	}
	SERVICE_TABLE_ENTRYW table[] = {
		{&g_serviceName[0], ServiceMain},
		{nullptr, nullptr},
	};
	InitializeCriticalSection(&g_statusLock);
	const BOOL dispatched = StartServiceCtrlDispatcherW(table);
	const DWORD dispatchError = dispatched ? 0 : GetLastError();
	DeleteCriticalSection(&g_statusLock);
	if (!dispatched) {
		fwprintf(stderr, L"bound-service.exe must be started by the Service Control Manager (error %lu)\n",
			dispatchError);
		return 1;
	}
	return 0;
}
