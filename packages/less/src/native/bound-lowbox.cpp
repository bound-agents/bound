#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <sddl.h>
#include <io.h>
#include <algorithm>
#include <cerrno>
#include <cctype>
#include <cwctype>
#include <fstream>
#include <iostream>
#include <memory>
#include <string>
#include <vector>
#include "lowbox-posix-sh.hpp"

#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "bcrypt.lib")

namespace {
extern HANDLE cleanupWatcher;
extern HANDLE watcherControlWrite;
extern HANDLE watcherReportRead;
struct Handle {
	HANDLE value = nullptr;
	~Handle() { reset(); }
	Handle() = default;
	Handle(const Handle&) = delete;
	Handle& operator=(const Handle&) = delete;
	Handle(Handle&& other) noexcept : value(other.release()) {}
	Handle& operator=(Handle&& other) noexcept {
		if (this != &other) reset(other.release());
		return *this;
	}
	void reset(HANDLE next = nullptr) {
		if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
		value = next;
	}
	HANDLE release() {
		HANDLE out = value;
		value = nullptr;
		return out;
	}
	operator HANDLE() const { return value; }
};

struct FindHandle {
	HANDLE value = INVALID_HANDLE_VALUE;
	~FindHandle() {
		if (value != INVALID_HANDLE_VALUE) FindClose(value);
	}
	FindHandle() = default;
	FindHandle(const FindHandle&) = delete;
	FindHandle& operator=(const FindHandle&) = delete;
	operator HANDLE() const { return value; }
};

struct LocalSid {
	PSID value = nullptr;
	~LocalSid() {
		if (value) FreeSid(value);
	}
	LocalSid() = default;
	LocalSid(const LocalSid&) = delete;
	LocalSid& operator=(const LocalSid&) = delete;
	operator PSID() const { return value; }
};

struct Profile {
	std::wstring name;
	PSID sid = nullptr;
	bool owned = false;
	~Profile() {
		if (sid) FreeSid(sid);
	}
};

// Saved DACL authority for one path. Only the DACL is captured and restored: owner and group are
// never changed by the helper, and writing them back needs SeRestorePrivilege or ownership.
// removeAceOnly records an in-place grant (ancestor traverse) whose restore removes exactly the
// profile's explicit ACE without rewriting or re-propagating the rest of the DACL.
struct SavedSecurity {
	std::wstring path;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	PACL dacl = nullptr;
	bool daclProtected = false;
	bool removeAceOnly = false;
	std::wstring sidString;
	~SavedSecurity() {
		if (descriptor) LocalFree(descriptor);
	}
};

struct AclScope {
	std::vector<std::unique_ptr<SavedSecurity>> saved;
	~AclScope() = default;
};

struct AttributeList {
	LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
	~AttributeList() {
		if (value) {
			DeleteProcThreadAttributeList(value);
			HeapFree(GetProcessHeap(), 0, value);
		}
	}
};

std::wstring windowsMessage(DWORD code) {
	wchar_t* text = nullptr;
	FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
		FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, code, 0, reinterpret_cast<wchar_t*>(&text), 0,
		nullptr);
	std::wstring out = text ? text : L"unknown Windows error";
	if (text) LocalFree(text);
	return out;
}

std::string utf8(const std::wstring& value) {
	if (value.empty()) return {};
	const int bytes = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
		nullptr, 0, nullptr, nullptr);
	std::string out(static_cast<size_t>(bytes), '\0');
	WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), bytes,
		nullptr, nullptr);
	return out;
}

std::wstring wide(const std::string& value) {
	if (value.empty()) return {};
	const int chars = MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
		nullptr, 0);
	std::wstring out(static_cast<size_t>(chars), L'\0');
	MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), chars);
	return out;
}

std::string jsonEscape(const std::string& value) {
	std::string out;
	for (unsigned char ch : value) {
		switch (ch) {
			case '\\': out += "\\\\"; break;
			case '"': out += "\\\""; break;
			case '\r': out += "\\r"; break;
			case '\n': out += "\\n"; break;
			case '\t': out += "\\t"; break;
			default:
				if (ch < 0x20) {
					char escaped[7];
					sprintf_s(escaped, "\\u%04x", ch);
					out += escaped;
				} else {
					out.push_back(static_cast<char>(ch));
				}
		}
	}
	return out;
}

HANDLE controlHandle = INVALID_HANDLE_VALUE;
HANDLE cleanupWatcher = INVALID_HANDLE_VALUE;
HANDLE watcherControlWrite = nullptr;
HANDLE watcherReportRead = nullptr;
std::wstring cleanupJournalPath;
std::wstring testNamespace;
constexpr DWORD LOWBOX_WATCHER_TIMEOUT_MS = 5000;
constexpr DWORD LOWBOX_RECOVERY_RETRY_MS = 1000;
constexpr DWORD LOWBOX_FAILED_HANDOFF_RESOLUTION_ATTEMPTS = 5;
constexpr wchar_t AUTHORITY_JOURNAL_VERSION[] = L"bound-lowbox-authority-v1";

enum class LocalAuthorityCleanupResult {
	CleanupComplete,
	AclRestoreFailed,
	ProfileDeleteFailed,
};

enum class AuthorityJournalState {
	Transferring,
	Active,
	Recoverable,
};

struct AuthorityJournal {
	AuthorityJournalState state = AuthorityJournalState::Recoverable;
	DWORD ownerPid = 0;
	ULONGLONG ownerCreationTime = 0;
	DWORD watcherPid = 0;
	ULONGLONG watcherCreationTime = 0;
	DWORD childPid = 0;
	ULONGLONG childCreationTime = 0;
	bool jobTreeDeathProof = false;
	std::wstring profileName;
	std::vector<std::wstring> authorityLines;
};

enum class FailedHandoffResolution {
	OwnerAuthorityRetained,
	OwnerTeardownComplete,
	IndeterminateWatcherOwned,
};

std::wstring authorityJournalPath(const std::wstring& profileName);
std::wstring authorityJournalPattern(const std::wstring& namespaceValue);
bool verifyAuthorityJournal(const std::wstring& path);
bool publishAuthorityJournalWatcher(const std::wstring& path, DWORD watcherPid,
	ULONGLONG watcherCreationTime);
FailedHandoffResolution resolveFailedHandoffJournal(const std::wstring& path,
	const std::wstring& profileName, DWORD ownerPid, ULONGLONG ownerCreationTime, DWORD watcherPid,
	ULONGLONG watcherCreationTime, HANDLE jobHandle, HANDLE childHandle);
bool markAuthorityJournalRecoverableLocked(const std::wstring& path, DWORD childPid,
	ULONGLONG childCreationTime, bool jobTreeDeathProof);
struct AuthorityCleanupFailure {
	std::wstring operation;
	DWORD win32 = ERROR_SUCCESS;
	HRESULT hresult = S_OK;
};

bool cleanupRecoverableAuthorityLocked(const std::wstring& path, const AuthorityJournal& parsed,
	AuthorityCleanupFailure* failure = nullptr);
bool recoverAuthorityJournalLocked(const std::wstring& path);
bool authorityPathMatchesProfile(const std::wstring& path, const std::wstring& profileName);
bool validateRecoverableAuthorityJournal(const std::wstring& path, const AuthorityJournal& parsed);
bool isAuthorityPathAllowed(const std::wstring& path);
bool isReparsePoint(const std::wstring& path);

LocalAuthorityCleanupResult restoreMaterializedAuthority(Profile& profile, AclScope& aclScope);
bool persistAuthorityJournal(const Profile& profile, const AclScope& scope,
	std::wstring& journalPath, AuthorityJournalState state, DWORD ownerPid,
	ULONGLONG ownerCreationTime, DWORD watcherPid, ULONGLONG watcherCreationTime,
	DWORD childPid, ULONGLONG childCreationTime, bool jobTreeDeathProof);
[[noreturn]] void retryMaterializedAuthorityRecovery(Profile& profile, AclScope& scope,
	DWORD journalError);
int fail(const char* code, const wchar_t* operation, DWORD win32);
void writeControl(const std::string& json);
enum class WatcherTerminalStatus {
	CleanupComplete,
	CleanupFailed,
	WatcherAbnormalExit,
};

struct WatcherTerminalReport {
	DWORD magic;
	DWORD childExitCode;
	DWORD cleanupResult;
	DWORD win32;
	HRESULT hresult;
	wchar_t operation[96];
};

constexpr DWORD LOWBOX_WATCHER_REPORT_MAGIC = 0x42575250;

enum class WatcherStartOutcome {
	ConfirmedArmed,
	FailedPreTransfer,
	FailedAfterWatcherCleanup,
	IndeterminateWatcherOwned,
};


struct WatcherStartResult {
	WatcherStartOutcome outcome;
	DWORD win32;
};

void closeArmedWatcherObservationHandles() {
	if (watcherControlWrite != nullptr) CloseHandle(watcherControlWrite);
	watcherControlWrite = nullptr;
	if (watcherReportRead != nullptr) CloseHandle(watcherReportRead);
	watcherReportRead = nullptr;
	if (cleanupWatcher != INVALID_HANDLE_VALUE) CloseHandle(cleanupWatcher);
	cleanupWatcher = INVALID_HANDLE_VALUE;
}

// timeoutMs bounds only the post-CANCEL observation. The normal runSpawn path passes INFINITE:
// the JS owner enforces the command timeout by killing this process, which signals the watcher's
// owner handle so it terminates the job tree and reports.
WatcherTerminalStatus awaitArmedWatcherTerminalStatus(WatcherTerminalReport& report, DWORD timeoutMs) {
	if (cleanupWatcher == INVALID_HANDLE_VALUE || watcherReportRead == nullptr) {
		closeArmedWatcherObservationHandles();
		return WatcherTerminalStatus::WatcherAbnormalExit;
	}
	// Closing the control pipe lets the watcher observe ERROR_BROKEN_PIPE and park on
	// {child, owner} with an INFINITE wait instead of polling the control pipe.
	if (watcherControlWrite != nullptr) CloseHandle(watcherControlWrite);
	watcherControlWrite = nullptr;
	const ULONGLONG started = GetTickCount64();
	bool reportReady = false;
	for (;;) {
		DWORD available = 0;
		if (!PeekNamedPipe(watcherReportRead, nullptr, 0, nullptr, &available, nullptr)) break;
		if (available >= sizeof(report)) {
			reportReady = true;
			break;
		}
		if (WaitForSingleObject(cleanupWatcher, 10) == WAIT_OBJECT_0) {
			// The watcher may have written its report between the peek above and its exit.
			available = 0;
			reportReady = PeekNamedPipe(watcherReportRead, nullptr, 0, nullptr, &available, nullptr) &&
				available >= sizeof(report);
			break;
		}
		if (timeoutMs != INFINITE && GetTickCount64() - started >= timeoutMs) break;
	}
	DWORD bytesRead = 0;
	const bool reportRead = reportReady &&
		ReadFile(watcherReportRead, &report, sizeof(report), &bytesRead, nullptr) &&
		bytesRead == sizeof(report) && report.magic == LOWBOX_WATCHER_REPORT_MAGIC;
	closeArmedWatcherObservationHandles();
	cleanupJournalPath.clear();
	if (!reportRead) return WatcherTerminalStatus::WatcherAbnormalExit;
	return report.cleanupResult == 0 ? WatcherTerminalStatus::CleanupComplete
		: WatcherTerminalStatus::CleanupFailed;
}

bool queryJobTreeEmpty(HANDLE jobHandle, bool& empty) {
	JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
	if (!QueryInformationJobObject(jobHandle, JobObjectBasicAccountingInformation, &accounting,
			sizeof(accounting), nullptr)) return false;
	empty = accounting.ActiveProcesses == 0;
	return true;
}

bool waitForJobTreeDeath(HANDLE jobHandle, HANDLE childHandle, DWORD timeoutMs) {
	const ULONGLONG started = GetTickCount64();
	for (;;) {
		bool empty = false;
		if (!queryJobTreeEmpty(jobHandle, empty)) return false;
		if (empty) return true;
		if (timeoutMs != INFINITE) {
			const ULONGLONG elapsed = GetTickCount64() - started;
			if (elapsed >= timeoutMs) return false;
		}
		const DWORD remaining = timeoutMs == INFINITE
			? INFINITE
			: static_cast<DWORD>(timeoutMs - (GetTickCount64() - started));
		const DWORD wait = WaitForSingleObject(childHandle, remaining);
		if (wait != WAIT_OBJECT_0 && wait != WAIT_TIMEOUT) return false;
		if (wait == WAIT_TIMEOUT) return false;
		Sleep(10);
	}
}


void requestArmedWatcherCancel() {
	if (watcherControlWrite == nullptr) return;
	const char cancelFrame[] = "CANCEL\n";
	DWORD written = 0;
	WriteFile(watcherControlWrite, cancelFrame, sizeof(cancelFrame) - 1, &written, nullptr);
	CloseHandle(watcherControlWrite);
	watcherControlWrite = nullptr;
}

void observeIndeterminateWatcherBoundedly() {
	if (cleanupWatcher == INVALID_HANDLE_VALUE) return;
	WaitForSingleObject(cleanupWatcher, LOWBOX_WATCHER_TIMEOUT_MS);
}

int failWithoutAuthorityMutation(const char* code, const wchar_t* operation, DWORD win32) {
	const std::string json = "{\"ok\":false,\"code\":\"" + std::string(code) +
		"\",\"operation\":\"" + jsonEscape(utf8(operation)) + "\",\"win32\":" +
		std::to_string(win32) + ",\"message\":\"" + jsonEscape(utf8(windowsMessage(win32))) +
		"\"}";
	writeControl(json);
	return 125;
}

[[noreturn]] void requestArmedWatcherCancelAndObserve() {
	requestArmedWatcherCancel();
	WatcherTerminalReport report{};
	const WatcherTerminalStatus status =
		awaitArmedWatcherTerminalStatus(report, LOWBOX_WATCHER_TIMEOUT_MS);
	if (status == WatcherTerminalStatus::CleanupFailed) {
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_WATCHER_CLEANUP\",\"operation\":\"" +
			jsonEscape(utf8(report.operation)) + "\",\"win32\":" + std::to_string(report.win32) +
			",\"hresult\":" + std::to_string(report.hresult) + "}");
	}
	ExitProcess(status == WatcherTerminalStatus::CleanupComplete ? 125 : 126);
}

[[noreturn]] void reportArmedWatcherAbnormalExit() {
	// The watcher process has already terminated, so cancellation cannot be delivered. The owner still
	// performs no authority mutation; startup can recover only if the watcher durably published
	// Recoverable after proving exact job-tree death.
	ExitProcess(126);
}


int failAfterCheckedLocalAuthorityCleanup(const char* code, const wchar_t* operation, DWORD win32,
	Profile& profile, AclScope& aclScope) {
	const LocalAuthorityCleanupResult cleanup = restoreMaterializedAuthority(profile, aclScope);
	if (cleanup == LocalAuthorityCleanupResult::CleanupComplete) {
		return fail(code, operation, win32);
	}

	// Cleanup did not finish, so preserve the still-owned profile and saved ACL state
	// in the same journal format consumed by next-start recovery. Destructors must not
	// retry authority mutation: this durable artifact is the only recovery owner.
	// No child was created on this path, so perform checked cleanup locally; never mint a
	// Recoverable journal without an exact child/job-tree death proof.
	retryMaterializedAuthorityRecovery(profile, aclScope, GetLastError());
}

[[noreturn]] void retrySuspendedChildDeathBeforeAuthorityCleanup(HANDLE childHandle, DWORD exitCode,
	Profile& profile, AclScope& aclScope) {
	// AssignProcessToJobObject failed while the primary thread was still suspended, so no child code
	// has run and no descendants can exist. Keep this owner alive until that exact process is dead;
	// unlike a job-contained tree, ordinary stale recovery has no independent liveness proof here.
	for (;;) {
		TerminateProcess(childHandle, exitCode);
		if (WaitForSingleObject(childHandle, LOWBOX_WATCHER_TIMEOUT_MS) == WAIT_OBJECT_0) {
			const LocalAuthorityCleanupResult cleanup = restoreMaterializedAuthority(profile, aclScope);
			if (cleanup == LocalAuthorityCleanupResult::CleanupComplete) ExitProcess(exitCode);
		}
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_SUSPENDED_CHILD_DEATH_RECOVERY_RETRY\","
			"\"operation\":\"TerminateProcess/WaitForSingleObject\"}");
		Sleep(LOWBOX_RECOVERY_RETRY_MS);
	}
}

int cleanupAuthorityAfterUncontainedSuspendedChildDeath(HANDLE childHandle, DWORD exitCode,
	const char* code, const wchar_t* operation, DWORD win32, Profile& profile, AclScope& aclScope) {
	const BOOL terminated = TerminateProcess(childHandle, exitCode);
	const DWORD childWait = WaitForSingleObject(childHandle, LOWBOX_WATCHER_TIMEOUT_MS);
	if (!terminated || childWait != WAIT_OBJECT_0) {
		retrySuspendedChildDeathBeforeAuthorityCleanup(childHandle, exitCode, profile, aclScope);
	}
	const LocalAuthorityCleanupResult cleanup = restoreMaterializedAuthority(profile, aclScope);
	if (cleanup == LocalAuthorityCleanupResult::AclRestoreFailed) {
		return fail("LOWBOX_ASSIGN_JOB_CLEANUP", L"SetNamedSecurityInfoW(restore)", GetLastError());
	}
	if (cleanup == LocalAuthorityCleanupResult::ProfileDeleteFailed) {
		return fail("LOWBOX_ASSIGN_JOB_PROFILE_DELETE", L"DeleteAppContainerProfile", GetLastError());
	}
	return fail(code, operation, win32);
}

bool terminateAndProveChildTreeDeathBeforeWatcherTransfer(HANDLE jobHandle, HANDLE childHandle,
	DWORD exitCode) {
	const BOOL terminated = TerminateJobObject(jobHandle, exitCode);
	if (!terminated && WaitForSingleObject(childHandle, 0) != WAIT_OBJECT_0) return false;
	return waitForJobTreeDeath(jobHandle, childHandle, LOWBOX_WATCHER_TIMEOUT_MS);
}

int failAfterDurableAuthorityJournal(const char* code, const wchar_t* operation, DWORD win32,
	HANDLE jobHandle, HANDLE childHandle, DWORD exitCode, Profile&, AclScope&) {
	// The durable journal is still Transferring: no watcher owns authority yet. Prove the exact child
	// and job tree dead, then retain this live owner forever. Startup must diagnose rather than infer
	// cleanup authority from process death.
	while (!terminateAndProveChildTreeDeathBeforeWatcherTransfer(jobHandle, childHandle, exitCode)) {
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_CHILD_DEATH_RECOVERY_RETRY\","
			"\"operation\":\"TerminateJobObject/WaitForSingleObject\"}");
		Sleep(LOWBOX_RECOVERY_RETRY_MS);
	}
	writeControl("{\"ok\":false,\"code\":\"" + std::string(code) +
		"\",\"operation\":\"" + jsonEscape(utf8(operation)) + "\",\"win32\":" +
		std::to_string(win32) + ",\"message\":\"" + jsonEscape(utf8(windowsMessage(win32))) +
		"\"}");
	for (;;) Sleep(LOWBOX_RECOVERY_RETRY_MS);
}

void writeControl(const std::string& json) {
	if (controlHandle == INVALID_HANDLE_VALUE) return;
	DWORD written = 0;
	const std::string line = json + "\n";
	WriteFile(controlHandle, line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
}

int fail(const char* code, const wchar_t* operation, DWORD win32) {
	const std::string json = "{\"ok\":false,\"code\":\"" + std::string(code) +
		"\",\"operation\":\"" + jsonEscape(utf8(operation)) + "\",\"win32\":" +
		std::to_string(win32) + ",\"message\":\"" + jsonEscape(utf8(windowsMessage(win32))) +
		"\"}";
	writeControl(json);
	if (cleanupWatcher != INVALID_HANDLE_VALUE) {
		// Report the failure with an explicit framed request, then observe only. The owner never executes
		// job termination, authority transition, or cleanup after the watcher is armed.
		requestArmedWatcherCancelAndObserve();
	}
	return 125;
}

int fail(const char* code, const wchar_t* operation) {
	return fail(code, operation, GetLastError());
}

bool parseControlFd(const std::wstring& value, HANDLE& handle) {
	wchar_t* end = nullptr;
	const long fd = wcstol(value.c_str(), &end, 10);
	if (!end || *end != L'\0' || fd < 0) return false;
	const intptr_t raw = _get_osfhandle(fd);
	if (raw == -1) return false;
	handle = reinterpret_cast<HANDLE>(raw);
	return true;
}

bool parseInheritedHandle(const std::wstring& value, HANDLE& handle) {
	wchar_t* end = nullptr;
	const unsigned long long raw = wcstoull(value.c_str(), &end, 10);
	if (!end || *end != L'\0' || raw == 0) return false;
	handle = reinterpret_cast<HANDLE>(static_cast<uintptr_t>(raw));
	return true;
}

// Host-side credential broker pipe (served by boundless, default DACL: AppContainers cannot open it).
// When set, spawn creates a per-command AppContainer-facing pipe and proxies to it (#414).
std::wstring credentialBrokerPipe;

bool parseArguments(int argc, wchar_t** argv, HANDLE& control, std::wstring& cwd,
	std::wstring& shell, std::wstring& shellFlag, std::wstring& command, std::wstring& network,
	std::vector<std::wstring>& writable, std::vector<std::wstring>& gitProtected,
	std::vector<std::wstring>& readonly, std::vector<std::wstring>& shellArgs, std::wstring& namespaceValue,
	std::vector<std::wstring>& denyRead) {
	if (argc < 2 || std::wstring(argv[1]) != L"spawn") return false;
	for (int i = 2; i < argc; i += 2) {
		if (i + 1 >= argc) return false;
		const std::wstring flag = argv[i];
		const std::wstring value = argv[i + 1];
		if (flag == L"--control-handle") {
			if (!parseControlFd(value, control)) return false;
		} else if (flag == L"--cwd") cwd = value;
		else if (flag == L"--shell") shell = value;
		else if (flag == L"--shell-flag") shellFlag = value;
		else if (flag == L"--command") command = value;
		else if (flag == L"--network") network = value;
		else if (flag == L"--writable") writable.push_back(value);
		else if (flag == L"--git-protected") gitProtected.push_back(value);
		else if (flag == L"--readonly") readonly.push_back(value);
		else if (flag == L"--deny-read") denyRead.push_back(value);
		else if (flag == L"--shell-arg") shellArgs.push_back(value);
		else if (flag == L"--test-namespace") namespaceValue = value;
		else if (flag == L"--credential-broker") credentialBrokerPipe = value;
		else return false;
	}
	return control != INVALID_HANDLE_VALUE && !cwd.empty() && !shell.empty() && !shellFlag.empty() &&
		!command.empty() && (network == L"open" || network == L"blocked") && !writable.empty();
}

std::wstring quoteArgument(const std::wstring& value) {
	// An empty argument must still occupy an argv slot, or every later position shifts.
	if (!value.empty() && value.find_first_of(L" \t\"") == std::wstring::npos) return value;
	std::wstring out = L"\"";
	size_t slashes = 0;
	for (wchar_t ch : value) {
		if (ch == L'\\') {
			++slashes;
			continue;
		}
		if (ch == L'"') {
			out.append(slashes * 2 + 1, L'\\');
			out.push_back(L'"');
			slashes = 0;
			continue;
		}
		out.append(slashes, L'\\');
		slashes = 0;
		out.push_back(ch);
	}
	out.append(slashes * 2, L'\\');
	out.push_back(L'"');
	return out;
}

std::wstring randomProfileName() {
	unsigned char bytes[16]{};
	if (BCryptGenRandom(nullptr, bytes, sizeof(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) return {};
	static constexpr wchar_t hex[] = L"0123456789abcdef";
	std::wstring name = L"Bound.Lowbox.";
	for (unsigned char byte : bytes) {
		name.push_back(hex[byte >> 4]);
		name.push_back(hex[byte & 15]);
	}
	return name;
}

bool createProfile(Profile& profile) {
	for (int attempt = 0; attempt < 8; ++attempt) {
		profile.name = randomProfileName();
		if (profile.name.empty()) return false;
		HRESULT result = CreateAppContainerProfile(profile.name.c_str(), profile.name.c_str(),
			profile.name.c_str(), nullptr, 0, &profile.sid);
		if (SUCCEEDED(result)) {
			profile.owned = true;
			return true;
		}
		if (HRESULT_CODE(result) != ERROR_ALREADY_EXISTS) {
			SetLastError(HRESULT_CODE(result));
			return false;
		}
	}
	SetLastError(ERROR_ALREADY_EXISTS);
	return false;
}

bool createInternetClientCapability(std::vector<unsigned char>& storage,
	SID_AND_ATTRIBUTES& capability) {
	DWORD size = SECURITY_MAX_SID_SIZE;
	storage.resize(size);
	if (!CreateWellKnownSid(WinCapabilityInternetClientSid, nullptr, storage.data(), &size)) return false;
	capability.Sid = storage.data();
	capability.Attributes = SE_GROUP_ENABLED;
	return true;
}

std::wstring authorityJournalPath(const std::wstring& profileName) {
	wchar_t temp[MAX_PATH]{};
	const DWORD length = GetTempPathW(MAX_PATH, temp);
	if (!length || length >= MAX_PATH) return {};
	const std::wstring namespacePart = testNamespace.empty() ? L"" : L"-" + testNamespace;
	return std::wstring(temp) + L"bound-lowbox" + namespacePart + L"-" + profileName + L".authority";
}

std::wstring authorityJournalPattern(const std::wstring& namespaceValue) {
	wchar_t temp[MAX_PATH]{};
	const DWORD length = GetTempPathW(MAX_PATH, temp);
	if (!length || length >= MAX_PATH) return {};
	const std::wstring namespacePart = namespaceValue.empty() ? L"" : L"-" + namespaceValue;
	return std::wstring(temp) + L"bound-lowbox" + namespacePart + L"-Bound.Lowbox.*.authority";
}

bool writeJournalLine(std::ofstream& journal, const std::wstring& value) {
	journal << utf8(value) << "\n";
	return journal.good();
}

constexpr wchar_t REMOVE_ACE_PREFIX[] = L"REMOVE-ACE:";

bool openForDacl(const std::wstring& path, DWORD access, Handle& out) {
	out.reset(CreateFileW(path.c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
		nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
	return out.value != INVALID_HANDLE_VALUE;
}

// Writes one object's DACL through SetKernelObjectSecurity, which does not walk descendants: the
// cost is O(1) regardless of how large the tree under the path is. Protection and auto-inherit
// control bits are carried over from the descriptor the DACL was read from.
bool writeDaclInPlace(HANDLE file, PACL dacl, SECURITY_DESCRIPTOR_CONTROL control) {
	SECURITY_DESCRIPTOR descriptor{};
	if (!InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
		!SetSecurityDescriptorDacl(&descriptor, TRUE, dacl, FALSE)) return false;
	// NtSetSecurityObject drops SE_DACL_AUTO_INHERITED unless SE_DACL_AUTO_INHERIT_REQ asks for it,
	// which would turn a D:AI descriptor into D: on every in-place write (stamp and revoke alike).
	const SECURITY_DESCRIPTOR_CONTROL bits =
		SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED | SE_DACL_AUTO_INHERIT_REQ;
	SECURITY_DESCRIPTOR_CONTROL wanted = control & (SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED);
	if (wanted & SE_DACL_AUTO_INHERITED) wanted |= SE_DACL_AUTO_INHERIT_REQ;
	if (!SetSecurityDescriptorControl(&descriptor, bits, wanted)) return false;
	return SetKernelObjectSecurity(file, DACL_SECURITY_INFORMATION, &descriptor) != FALSE;
}

// Removes every explicit (non-inherited) ACCESS_ALLOWED ACE for sidString from path, leaving the
// rest of the DACL as it is now. Concurrent helpers that add their own ACEs to the same ancestor
// therefore never erase each other's grants, which a whole-DACL snapshot restore would.
bool removeSidAceInPlace(const std::wstring& path, const std::wstring& sidString) {
	PSID sid = nullptr;
	if (!ConvertStringSidToSidW(sidString.c_str(), &sid)) return false;
	std::unique_ptr<void, decltype(&LocalFree)> sidGuard(sid, &LocalFree);
	Handle file;
	if (!openForDacl(path, READ_CONTROL | WRITE_DAC, file)) return false;
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	const DWORD status = GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr,
		nullptr, &dacl, nullptr, &descriptor);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	std::unique_ptr<void, decltype(&LocalFree)> descriptorGuard(descriptor, &LocalFree);
	if (!dacl) return true;
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
	std::vector<unsigned char> storage(dacl->AclSize);
	PACL next = reinterpret_cast<PACL>(storage.data());
	if (!InitializeAcl(next, static_cast<DWORD>(storage.size()), dacl->AclRevision)) return false;
	bool removed = false;
	for (DWORD index = 0; index < dacl->AceCount; ++index) {
		void* rawAce = nullptr;
		if (!GetAce(dacl, index, &rawAce)) return false;
		const auto* header = static_cast<ACE_HEADER*>(rawAce);
		if (header->AceType == ACCESS_ALLOWED_ACE_TYPE && (header->AceFlags & INHERITED_ACE) == 0 &&
			EqualSid(reinterpret_cast<PSID>(&static_cast<ACCESS_ALLOWED_ACE*>(rawAce)->SidStart), sid)) {
			removed = true;
			continue;
		}
		if (!AddAce(next, dacl->AclRevision, MAXDWORD, rawAce, header->AceSize)) return false;
	}
	return !removed || writeDaclInPlace(file, next, control);
}

bool restoreSavedDacl(const SavedSecurity& record) {
	if (record.removeAceOnly) return removeSidAceInPlace(record.path, record.sidString);
	const SECURITY_INFORMATION daclProtection = record.daclProtected
		? PROTECTED_DACL_SECURITY_INFORMATION
		: UNPROTECTED_DACL_SECURITY_INFORMATION;
	const DWORD status = SetNamedSecurityInfoW(const_cast<LPWSTR>(record.path.c_str()),
		SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | daclProtection, nullptr, nullptr, record.dacl,
		nullptr);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	return true;
}

LocalAuthorityCleanupResult restoreMaterializedAuthority(Profile& profile, AclScope& aclScope) {
	for (auto it = aclScope.saved.rbegin(); it != aclScope.saved.rend(); ++it) {
		if (!restoreSavedDacl(**it)) return LocalAuthorityCleanupResult::AclRestoreFailed;
	}
	aclScope.saved.clear();

	if (profile.owned) {
		const HRESULT deleted = DeleteAppContainerProfile(profile.name.c_str());
		if (FAILED(deleted)) {
			SetLastError(HRESULT_CODE(deleted));
			return LocalAuthorityCleanupResult::ProfileDeleteFailed;
		}
		profile.owned = false;
	}
	return LocalAuthorityCleanupResult::CleanupComplete;
}

[[noreturn]] void retryMaterializedAuthorityRecovery(Profile& profile, AclScope& scope,
	DWORD journalError) {
	// Returning or terminating here would abandon materialized authority without a recoverable
	// journal. Keep this process alive as the authority owner until either checked cleanup succeeds
	// or the complete journal reaches durable storage.
	for (;;) {
		const LocalAuthorityCleanupResult cleanup = restoreMaterializedAuthority(profile, scope);
		if (cleanup == LocalAuthorityCleanupResult::CleanupComplete) {
			writeControl("{\"ok\":false,\"code\":\"LOWBOX_LOCAL_CLEANUP_RECOVERED\","
				"\"operation\":\"authority cleanup retry\",\"journal_win32\":" +
				std::to_string(journalError) + "}");
			ExitProcess(125);
		}

		// This retry path has no child/job handle. It must keep ownership and retry checked local
		// cleanup rather than publishing Recoverable authority without an exact death proof.
		journalError = GetLastError();
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_LOCAL_CLEANUP_RECOVERY_RETRY\","
			"\"operation\":\"authority cleanup and durable journal persistence\","
			"\"journal_win32\":" + std::to_string(journalError) + "}");
		Sleep(LOWBOX_RECOVERY_RETRY_MS);
	}
}

bool persistAuthorityJournal(const Profile& profile, const AclScope& scope,
	std::wstring& journalPath, AuthorityJournalState state, DWORD ownerPid,
	ULONGLONG ownerCreationTime, DWORD watcherPid, ULONGLONG watcherCreationTime,
	DWORD childPid, ULONGLONG childCreationTime, bool jobTreeDeathProof) {
	journalPath = authorityJournalPath(profile.name);
	if (journalPath.empty()) return false;
	const std::wstring partialPath = journalPath + L".partial";
	std::ofstream journal(partialPath, std::ios::binary | std::ios::trunc);
	bool complete = journal &&
		writeJournalLine(journal, AUTHORITY_JOURNAL_VERSION) &&
		writeJournalLine(journal, state == AuthorityJournalState::Transferring ? L"transferring" :
			state == AuthorityJournalState::Active ? L"active" : L"recoverable") &&
		writeJournalLine(journal, std::to_wstring(ownerPid)) &&
		writeJournalLine(journal, std::to_wstring(ownerCreationTime)) &&
		writeJournalLine(journal, std::to_wstring(watcherPid)) &&
		writeJournalLine(journal, std::to_wstring(watcherCreationTime)) &&
		writeJournalLine(journal, std::to_wstring(childPid)) &&
		writeJournalLine(journal, std::to_wstring(childCreationTime)) &&
		writeJournalLine(journal, jobTreeDeathProof ? L"job-tree-dead" : L"unproven") &&
		writeJournalLine(journal, profile.name);
	for (const auto& record : scope.saved) {
		if (!complete) break;
		if (record->removeAceOnly) {
			complete = writeJournalLine(journal, record->path) &&
				writeJournalLine(journal, std::wstring(REMOVE_ACE_PREFIX) + record->sidString);
			continue;
		}
		LPWSTR sddl = nullptr;
		if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(record->descriptor, SDDL_REVISION_1,
			DACL_SECURITY_INFORMATION, &sddl, nullptr)) {
			complete = false;
			break;
		}
		complete = writeJournalLine(journal, record->path) && writeJournalLine(journal, sddl);
		LocalFree(sddl);
	}
	journal.flush();
	complete = complete && journal.good();
	journal.close();
	if (complete && MoveFileExW(partialPath.c_str(), journalPath.c_str(),
		MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return true;

	DeleteFileW(partialPath.c_str());
	return false;
}

// Journal authority lines are either a DACL SDDL to write back, or REMOVE-ACE:<sid> for an in-place
// grant. Journals written before DACL-only restore also carry O:/G: sections; those are ignored so
// recovery never needs ownership or SeRestorePrivilege.
bool restoreSecurityFromSddl(const std::wstring& path, const std::wstring& sddl) {
	const size_t prefixLength = wcslen(REMOVE_ACE_PREFIX);
	if (sddl.compare(0, prefixLength, REMOVE_ACE_PREFIX) == 0) {
		return removeSidAceInPlace(path, sddl.substr(prefixLength));
	}
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1,
		&descriptor, nullptr)) return false;
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	PACL dacl = nullptr;
	BOOL present = FALSE, defaulted = FALSE;
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorDacl(descriptor, &present, &dacl, &defaulted) ||
		!GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
	const SECURITY_INFORMATION protection = (control & SE_DACL_PROTECTED) != 0
		? PROTECTED_DACL_SECURITY_INFORMATION
		: UNPROTECTED_DACL_SECURITY_INFORMATION;
	const DWORD status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION | protection, nullptr, nullptr, present ? dacl : nullptr, nullptr);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	return true;
}

bool parseJournalDword(const std::string& text, DWORD& value) {
	if (text.empty() || text.find_first_not_of("0123456789") != std::string::npos) return false;
	errno = 0;
	wchar_t* end = nullptr;
	const std::wstring valueText = wide(text);
	const unsigned long parsed = wcstoul(valueText.c_str(), &end, 10);
	if (errno == ERANGE || !end || *end != L'\0' || parsed > MAXDWORD) return false;
	value = static_cast<DWORD>(parsed);
	return true;
}

bool parseJournalUlonglong(const std::string& text, ULONGLONG& value) {
	if (text.empty() || text.find_first_not_of("0123456789") != std::string::npos) return false;
	errno = 0;
	wchar_t* end = nullptr;
	const std::wstring valueText = wide(text);
	const unsigned long long parsed = _wcstoui64(valueText.c_str(), &end, 10);
	if (errno == ERANGE || !end || *end != L'\0') return false;
	value = static_cast<ULONGLONG>(parsed);
	return true;
}

bool readAuthorityJournal(const std::wstring& path, AuthorityJournal& parsed) {
	std::ifstream journal(path, std::ios::binary);
	if (!journal) return false;
	std::vector<std::string> lines;
	std::string line;
	while (std::getline(journal, line)) lines.push_back(line);
	if (!journal.eof() || lines.empty()) return false;

	const std::string currentVersion = utf8(AUTHORITY_JOURNAL_VERSION);
	const bool versioned = lines[0] == currentVersion;
	const bool legacy = lines[0] == "transferring" || lines[0] == "active" ||
		lines[0] == "recoverable";
	if (!versioned && !legacy) return false;
	const size_t fieldOffset = versioned ? 1 : 0;
	constexpr size_t legacyFieldCount = 9;
	const size_t fieldCount = legacyFieldCount + fieldOffset;
	if (lines.size() < fieldCount || (lines.size() - fieldCount) % 2 != 0) return false;
	AuthorityJournal candidate;
	if (lines[fieldOffset] == "transferring") candidate.state = AuthorityJournalState::Transferring;
	else if (lines[fieldOffset] == "active") candidate.state = AuthorityJournalState::Active;
	else if (lines[fieldOffset] == "recoverable") candidate.state = AuthorityJournalState::Recoverable;
	else return false;
	if (!parseJournalDword(lines[fieldOffset + 1], candidate.ownerPid) ||
		!parseJournalUlonglong(lines[fieldOffset + 2], candidate.ownerCreationTime) ||
		!parseJournalDword(lines[fieldOffset + 3], candidate.watcherPid) ||
		!parseJournalUlonglong(lines[fieldOffset + 4], candidate.watcherCreationTime) ||
		!parseJournalDword(lines[fieldOffset + 5], candidate.childPid) ||
		!parseJournalUlonglong(lines[fieldOffset + 6], candidate.childCreationTime)) return false;
	if (lines[fieldOffset + 7] == "job-tree-dead") candidate.jobTreeDeathProof = true;
	else if (lines[fieldOffset + 7] == "unproven") candidate.jobTreeDeathProof = false;
	else return false;
	if (lines[fieldOffset + 8].empty()) return false;
	candidate.profileName = wide(lines[fieldOffset + 8]);
	for (size_t i = fieldCount; i < lines.size(); ++i) {
		if (lines[i].empty()) return false;
		candidate.authorityLines.push_back(wide(lines[i]));
	}
	if (candidate.authorityLines.size() % 2 != 0) return false;
	parsed = std::move(candidate);
	return true;
}

bool verifyAuthorityJournal(const std::wstring& path) {
	AuthorityJournal parsed;
	return readAuthorityJournal(path, parsed);
}

bool processCreationTime(HANDLE process, ULONGLONG& creationTime) {
	FILETIME creation{}, exit{}, kernel{}, user{};
	if (!GetProcessTimes(process, &creation, &exit, &kernel, &user)) return false;
	creationTime = (static_cast<ULONGLONG>(creation.dwHighDateTime) << 32) | creation.dwLowDateTime;
	return true;
}

std::wstring authorityRecoveryMutexName(const std::wstring& journalPath) {
	ULONGLONG hash = 1469598103934665603ULL;
	for (wchar_t ch : journalPath) {
		hash ^= static_cast<ULONGLONG>(towlower(ch));
		hash *= 1099511628211ULL;
	}
	return L"Local\\Bound.Lowbox.Authority." + std::to_wstring(hash);
}

struct AuthorityRecoveryLock {
	HANDLE value = nullptr;
	bool acquired = false;
	explicit AuthorityRecoveryLock(const std::wstring& journalPath) {
		const std::wstring name = authorityRecoveryMutexName(journalPath);
		value = CreateMutexW(nullptr, FALSE, name.c_str());
		if (!value) return;
		const DWORD wait = WaitForSingleObject(value, INFINITE);
		acquired = wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED;
	}
	void release() {
		if (!acquired) return;
		ReleaseMutex(value);
		acquired = false;
	}
	~AuthorityRecoveryLock() {
		release();
		if (value) CloseHandle(value);
	}
	AuthorityRecoveryLock(const AuthorityRecoveryLock&) = delete;
	AuthorityRecoveryLock& operator=(const AuthorityRecoveryLock&) = delete;
	explicit operator bool() const { return acquired; }
};

enum class ProcessIdentityStatus { Alive, Dead, Unknown };

ProcessIdentityStatus processIdentityStatus(DWORD pid, ULONGLONG expectedCreationTime) {
	if (pid == 0 || expectedCreationTime == 0) return ProcessIdentityStatus::Unknown;
	Handle process;
	process.value = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
	if (!process.value) {
		// A nonzero nonexistent PID yields ERROR_INVALID_PARAMETER; access denied is not death.
		return GetLastError() == ERROR_INVALID_PARAMETER
			? ProcessIdentityStatus::Dead : ProcessIdentityStatus::Unknown;
	}
	ULONGLONG creationTime = 0;
	if (!processCreationTime(process.value, creationTime)) return ProcessIdentityStatus::Unknown;
	if (creationTime != expectedCreationTime) return ProcessIdentityStatus::Dead;
	switch (WaitForSingleObject(process.value, 0)) {
	case WAIT_OBJECT_0: return ProcessIdentityStatus::Dead;
	case WAIT_TIMEOUT: return ProcessIdentityStatus::Alive;
	default: return ProcessIdentityStatus::Unknown;
	}
}

const char* staleAuthorityCode(AuthorityJournalState state) {
	return state == AuthorityJournalState::Transferring
		? "LOWBOX_STALE_AUTHORITY_TRANSFERRING"
		: "LOWBOX_STALE_AUTHORITY_ACTIVE";
}

const char* processIdentityStatusName(ProcessIdentityStatus status) {
	return status == ProcessIdentityStatus::Alive ? "alive" :
		status == ProcessIdentityStatus::Dead ? "dead" : "unknown";
}

void reportStaleAuthorityDiagnostic(const std::wstring& path, const AuthorityJournal& journal,
	ProcessIdentityStatus ownerStatus, ProcessIdentityStatus watcherStatus) {
	// FILETIMEs exceed the exact integer range of a JSON number in JavaScript.
	writeControl("{\"ok\":false,\"code\":\"" + std::string(staleAuthorityCode(journal.state)) +
		"\",\"operation\":\"" + jsonEscape(utf8(path)) + "\",\"owner_pid\":" +
		std::to_string(journal.ownerPid) + ",\"owner_created\":\"" +
		std::to_string(journal.ownerCreationTime) + "\",\"owner_status\":\"" +
		processIdentityStatusName(ownerStatus) + "\",\"watcher_pid\":" +
		std::to_string(journal.watcherPid) + ",\"watcher_created\":\"" +
		std::to_string(journal.watcherCreationTime) + "\",\"watcher_status\":\"" +
		processIdentityStatusName(watcherStatus) + "\"}");
}

bool rewriteAuthorityJournal(const std::wstring& path, const AuthorityJournal& parsed,
	AuthorityJournalState state, DWORD ownerPid, ULONGLONG ownerCreationTime, DWORD watcherPid,
	ULONGLONG watcherCreationTime, DWORD childPid, ULONGLONG childCreationTime,
	bool jobTreeDeathProof) {
	const std::wstring partialPath = path + L".partial";
	std::ofstream journal(partialPath, std::ios::binary | std::ios::trunc);
	bool complete = journal &&
		writeJournalLine(journal, AUTHORITY_JOURNAL_VERSION) &&
		writeJournalLine(journal, state == AuthorityJournalState::Transferring ? L"transferring" :
			state == AuthorityJournalState::Active ? L"active" : L"recoverable") &&
		writeJournalLine(journal, std::to_wstring(ownerPid)) &&
		writeJournalLine(journal, std::to_wstring(ownerCreationTime)) &&
		writeJournalLine(journal, std::to_wstring(watcherPid)) &&
		writeJournalLine(journal, std::to_wstring(watcherCreationTime)) &&
		writeJournalLine(journal, std::to_wstring(childPid)) &&
		writeJournalLine(journal, std::to_wstring(childCreationTime)) &&
		writeJournalLine(journal, jobTreeDeathProof ? L"job-tree-dead" : L"unproven") &&
		writeJournalLine(journal, parsed.profileName);
	for (const auto& value : parsed.authorityLines) complete = complete && writeJournalLine(journal, value);
	journal.flush();
	complete = complete && journal.good();
	journal.close();
	if (complete && MoveFileExW(partialPath.c_str(), path.c_str(),
		MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return true;
	DeleteFileW(partialPath.c_str());
	return false;
}

bool publishAuthorityJournalWatcher(const std::wstring& path, DWORD watcherPid,
	ULONGLONG watcherCreationTime) {
	AuthorityRecoveryLock recoveryLock(path);
	if (!recoveryLock) return false;
	AuthorityJournal parsed;
	if (!readAuthorityJournal(path, parsed) || parsed.state != AuthorityJournalState::Transferring) {
		return false;
	}
	return rewriteAuthorityJournal(path, parsed, AuthorityJournalState::Transferring, parsed.ownerPid,
		parsed.ownerCreationTime, watcherPid, watcherCreationTime, parsed.childPid,
		parsed.childCreationTime, false);
}

bool activateAuthorityJournalWatcher(const std::wstring& path, DWORD watcherPid,
	ULONGLONG watcherCreationTime) {
	AuthorityRecoveryLock recoveryLock(path);
	if (!recoveryLock) return false;
	AuthorityJournal parsed;
	if (!readAuthorityJournal(path, parsed) || parsed.state != AuthorityJournalState::Transferring ||
		parsed.watcherPid != watcherPid || parsed.watcherCreationTime != watcherCreationTime) {
		return false;
	}
	return rewriteAuthorityJournal(path, parsed, AuthorityJournalState::Active, parsed.ownerPid,
		parsed.ownerCreationTime, watcherPid, watcherCreationTime, parsed.childPid,
		parsed.childCreationTime, false);
}

bool restoreAuthorityFromJournalLocked(const std::wstring& path, const AuthorityJournal& parsed) {
	if (!authorityPathMatchesProfile(path, parsed.profileName)) return false;
	for (size_t i = parsed.authorityLines.size(); i >= 2; i -= 2) {
		if (!isAuthorityPathAllowed(parsed.authorityLines[i - 2]) ||
			!restoreSecurityFromSddl(parsed.authorityLines[i - 2], parsed.authorityLines[i - 1])) return false;
	}
	const HRESULT deleted = DeleteAppContainerProfile(parsed.profileName.c_str());
	if (FAILED(deleted) && HRESULT_CODE(deleted) != ERROR_NOT_FOUND) {
		SetLastError(HRESULT_CODE(deleted));
		return false;
	}
	return true;
}

FailedHandoffResolution resolveFailedHandoffJournal(const std::wstring& path,
	const std::wstring& profileName, DWORD ownerPid, ULONGLONG ownerCreationTime, DWORD watcherPid,
	ULONGLONG watcherCreationTime, HANDLE jobHandle, HANDLE childHandle) {
	AuthorityJournal parsed;
	{
		AuthorityRecoveryLock recoveryLock(path);
		if (!recoveryLock) return FailedHandoffResolution::IndeterminateWatcherOwned;
		if (!readAuthorityJournal(path, parsed)) {
			return FailedHandoffResolution::IndeterminateWatcherOwned;
		}
		if (parsed.state == AuthorityJournalState::Active) {
			return FailedHandoffResolution::IndeterminateWatcherOwned;
		}
		if (parsed.state != AuthorityJournalState::Transferring || parsed.ownerPid != ownerPid ||
			parsed.ownerCreationTime != ownerCreationTime || parsed.profileName != profileName ||
			parsed.watcherPid != watcherPid || parsed.watcherCreationTime != watcherCreationTime ||
			parsed.jobTreeDeathProof) {
			return FailedHandoffResolution::IndeterminateWatcherOwned;
		}
		if (rewriteAuthorityJournal(path, parsed, AuthorityJournalState::Transferring,
			ownerPid, ownerCreationTime, 0, 0, parsed.childPid, parsed.childCreationTime, false)) {
			return FailedHandoffResolution::OwnerAuthorityRetained;
		}
	}
	// The reset rewrite can fail after another actor advances the journal. Reacquire the recovery
	// lock and re-read before exercising any parent teardown authority; keep this lock through kill
	// initiation so the watcher cannot publish Active between the decision and TerminateJobObject.
	AuthorityRecoveryLock fallbackLock(path);
	if (!fallbackLock) return FailedHandoffResolution::IndeterminateWatcherOwned;
	AuthorityJournal fresh;
	if (!readAuthorityJournal(path, fresh) || fresh.state == AuthorityJournalState::Active ||
		fresh.state != AuthorityJournalState::Transferring || fresh.ownerPid != ownerPid ||
		fresh.ownerCreationTime != ownerCreationTime || fresh.profileName != profileName ||
		fresh.watcherPid != watcherPid || fresh.watcherCreationTime != watcherCreationTime ||
		fresh.childPid != parsed.childPid || fresh.childCreationTime != parsed.childCreationTime ||
		fresh.jobTreeDeathProof) {
		return FailedHandoffResolution::IndeterminateWatcherOwned;
	}
	parsed = std::move(fresh);
	const BOOL terminated = TerminateJobObject(jobHandle, 125);
	if ((!terminated && WaitForSingleObject(childHandle, 0) != WAIT_OBJECT_0) ||
		!waitForJobTreeDeath(jobHandle, childHandle, LOWBOX_WATCHER_TIMEOUT_MS)) {
		return FailedHandoffResolution::IndeterminateWatcherOwned;
	}
	bool authorityRestored = false;
	for (DWORD attempt = 0; attempt < LOWBOX_FAILED_HANDOFF_RESOLUTION_ATTEMPTS; attempt++) {
		if (!authorityRestored) {
			authorityRestored = restoreAuthorityFromJournalLocked(path, parsed);
		}
		if (authorityRestored &&
			(DeleteFileW(path.c_str()) || GetLastError() == ERROR_FILE_NOT_FOUND)) {
			return FailedHandoffResolution::OwnerTeardownComplete;
		}
		if (attempt + 1 < LOWBOX_FAILED_HANDOFF_RESOLUTION_ATTEMPTS) {
			Sleep(LOWBOX_RECOVERY_RETRY_MS);
		}
	}
	if (!authorityRestored) return FailedHandoffResolution::IndeterminateWatcherOwned;
	// Teardown is complete, so deletion failure must not leave the dead watcher encoded as an
	// authority holder. Persist owner-only Transferring state for a later checked owner retry.
	if (rewriteAuthorityJournal(path, parsed, AuthorityJournalState::Transferring,
		ownerPid, ownerCreationTime, 0, 0, parsed.childPid, parsed.childCreationTime, true)) {
		return FailedHandoffResolution::OwnerAuthorityRetained;
	}
	return FailedHandoffResolution::IndeterminateWatcherOwned;
}

bool markAuthorityJournalRecoverableLocked(const std::wstring& path, DWORD childPid,
	ULONGLONG childCreationTime, bool jobTreeDeathProof) {
	if (!jobTreeDeathProof) return false;
	AuthorityJournal parsed;
	if (!readAuthorityJournal(path, parsed) || parsed.state != AuthorityJournalState::Active ||
		parsed.childPid != childPid || parsed.childCreationTime != childCreationTime) {
		return false;
	}
	return rewriteAuthorityJournal(path, parsed, AuthorityJournalState::Recoverable, 0, 0, 0, 0,
		childPid, childCreationTime, jobTreeDeathProof);
}

bool authorityPathMatchesProfile(const std::wstring& path, const std::wstring& profileName) {
	return !profileName.empty() && path == authorityJournalPath(profileName);
}

bool validateRecoverableAuthorityJournal(const std::wstring& path, const AuthorityJournal& parsed) {
	return parsed.state == AuthorityJournalState::Recoverable && parsed.jobTreeDeathProof &&
		parsed.ownerPid == 0 && parsed.ownerCreationTime == 0 && parsed.watcherPid == 0 &&
		parsed.watcherCreationTime == 0 && parsed.childPid != 0 && parsed.childCreationTime != 0 &&
		authorityPathMatchesProfile(path, parsed.profileName);
}

bool isAuthorityPathAllowed(const std::wstring& path) {
	if (path.empty() || isReparsePoint(path)) return false;
	const DWORD attributes = GetFileAttributesW(path.c_str());
	return attributes != INVALID_FILE_ATTRIBUTES;
}

void reportAuthorityCleanupFailure(const wchar_t*, DWORD win32, HRESULT = S_OK) {
	SetLastError(win32);
}

void captureAuthorityCleanupFailure(AuthorityCleanupFailure* failure, const wchar_t* operation,
	DWORD win32, HRESULT hresult = S_OK) {
	if (failure) {
		failure->operation = operation;
		failure->win32 = win32;
		failure->hresult = hresult;
	}
	reportAuthorityCleanupFailure(operation, win32, hresult);
}

bool cleanupRecoverableAuthorityLocked(const std::wstring& path, const AuthorityJournal& parsed,
	AuthorityCleanupFailure* failure) {
	for (size_t i = parsed.authorityLines.size(); i >= 2; i -= 2) {
		if (!isAuthorityPathAllowed(parsed.authorityLines[i - 2]) ||
			!restoreSecurityFromSddl(parsed.authorityLines[i - 2], parsed.authorityLines[i - 1])) {
			const DWORD error = GetLastError();
			captureAuthorityCleanupFailure(failure, L"restore ACLs", error);
			SetLastError(error);
			return false;
		}
	}
	const HRESULT deleted = DeleteAppContainerProfile(parsed.profileName.c_str());
	if (FAILED(deleted) && HRESULT_CODE(deleted) != ERROR_NOT_FOUND) {
		const DWORD error = HRESULT_CODE(deleted);
		captureAuthorityCleanupFailure(failure, L"DeleteAppContainerProfile", error, deleted);
		SetLastError(error);
		return false;
	}
	if (!DeleteFileW(path.c_str()) && GetLastError() != ERROR_FILE_NOT_FOUND) {
		const DWORD error = GetLastError();
		captureAuthorityCleanupFailure(failure, L"DeleteFileW(authority journal)", error);
		SetLastError(error);
		return false;
	}
	return true;
}

bool recoverAuthorityJournalLocked(const std::wstring& path) {
	AuthorityJournal parsed;
	if (!readAuthorityJournal(path, parsed)) return false;
	if (!validateRecoverableAuthorityJournal(path, parsed)) return false;
	return cleanupRecoverableAuthorityLocked(path, parsed);
}

bool recoverAuthorityJournal(const std::wstring& path) {
	AuthorityRecoveryLock recoveryLock(path);
	if (!recoveryLock) return false;
	return recoverAuthorityJournalLocked(path);
}

// #779: one journal this pass cannot read or reclaim belongs to another profile, so it must not
// refuse the new spawn (which mints a fresh profile). Name it on the control pipe and move on.
void reportUnrecoveredAuthority(const std::wstring& path, const char* stage, DWORD win32,
	const AuthorityJournal* journal) {
	writeControl("{\"ok\":false,\"code\":\"LOWBOX_STALE_AUTHORITY_UNRECOVERED\",\"operation\":\"" +
		jsonEscape(utf8(path)) + "\",\"stage\":\"" + stage + "\",\"win32\":" + std::to_string(win32) +
		",\"owner_pid\":" + std::to_string(journal ? journal->ownerPid : 0) + ",\"owner_created\":\"" +
		std::to_string(journal ? journal->ownerCreationTime : 0) + "\",\"watcher_pid\":" +
		std::to_string(journal ? journal->watcherPid : 0) + ",\"watcher_created\":\"" +
		std::to_string(journal ? journal->watcherCreationTime : 0) + "\"}");
}

enum class JournalRecovery { Reclaimed, LeftInPlace, Vanished, Failed };

JournalRecovery reclaimDeadAuthorityLocked(const std::wstring& path, const AuthorityJournal& journal) {
	if (!rewriteAuthorityJournal(path, journal, AuthorityJournalState::Recoverable, 0, 0, 0, 0,
		journal.childPid, journal.childCreationTime, true)) return JournalRecovery::Failed;
	AuthorityJournal recoverable;
	if (!readAuthorityJournal(path, recoverable) ||
		!cleanupRecoverableAuthorityLocked(path, recoverable)) return JournalRecovery::Failed;
	DeleteFileW((path + L".pins").c_str());
	return JournalRecovery::Reclaimed;
}

JournalRecovery recoverOneAuthorityJournalLocked(const std::wstring& path, AuthorityJournal& journal) {
	if (!readAuthorityJournal(path, journal)) {
		// A sibling session finished and deleted its journal between enumeration and the lock.
		return GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES &&
				GetLastError() == ERROR_FILE_NOT_FOUND
			? JournalRecovery::Vanished : JournalRecovery::Failed;
	}
	if (journal.state == AuthorityJournalState::Recoverable) {
		return recoverAuthorityJournalLocked(path) ? JournalRecovery::Reclaimed : JournalRecovery::Failed;
	}
	const auto ownerStatus = processIdentityStatus(journal.ownerPid, journal.ownerCreationTime);
	const auto childDead = [&]() {
		return processIdentityStatus(journal.childPid, journal.childCreationTime) ==
			ProcessIdentityStatus::Dead;
	};
	if (journal.state == AuthorityJournalState::Transferring && journal.watcherPid == 0 &&
		journal.watcherCreationTime == 0 && ownerStatus == ProcessIdentityStatus::Dead && childDead()) {
		// Owner died before any watcher was published, and the child is gone too: nothing can
		// still hold the authority, so the journal is recoverable.
		return reclaimDeadAuthorityLocked(path, journal);
	}
	const auto watcherStatus =
		processIdentityStatus(journal.watcherPid, journal.watcherCreationTime);
	if (journal.watcherPid != 0 && ownerStatus == ProcessIdentityStatus::Dead &&
		watcherStatus == ProcessIdentityStatus::Dead && childDead()) {
		// #779: the owner and the published watcher are the only processes that ever hold the job
		// handle. With both exact identities dead, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE has already
		// ended the job tree, so nothing can still use the authority. A watcher killed alongside its
		// owner (process-tree kill, service stop, logoff) otherwise leaves this journal, its ACEs
		// and its profile in place forever and every later spawn reports it again.
		return reclaimDeadAuthorityLocked(path, journal);
	}
	// Owner liveness alone never authorizes cleanup of a watcher-owned journal.
	reportStaleAuthorityDiagnostic(path, journal, ownerStatus, watcherStatus);
	return JournalRecovery::LeftInPlace;
}

JournalRecovery recoverOneAuthorityJournal(const std::wstring& path, AuthorityJournal& journal,
	DWORD& error) {
	AuthorityRecoveryLock recoveryLock(path);
	const JournalRecovery outcome = recoveryLock
		? recoverOneAuthorityJournalLocked(path, journal)
		: JournalRecovery::Failed;
	// Capture before the lock's ReleaseMutex/CloseHandle can overwrite the thread error.
	error = outcome == JournalRecovery::Failed ? GetLastError() : ERROR_SUCCESS;
	return outcome;
}

// Returns false only when the journal directory cannot be enumerated. `unrecovered` counts journals
// that could not be read or reclaimed; each one is reported and skipped.
bool recoverStaleAuthority(const std::wstring& namespaceValue, DWORD* unrecovered = nullptr) {
	if (unrecovered) *unrecovered = 0;
	wchar_t temp[MAX_PATH]{};
	const DWORD length = GetTempPathW(MAX_PATH, temp);
	if (!length || length >= MAX_PATH) return false;
	WIN32_FIND_DATAW found{};
	const std::wstring pattern = authorityJournalPattern(namespaceValue);
	if (pattern.empty()) return false;
	FindHandle search;
	search.value = FindFirstFileW(pattern.c_str(), &found);
	if (search.value == INVALID_HANDLE_VALUE) {
		return GetLastError() == ERROR_FILE_NOT_FOUND;
	}
	do {
		const std::wstring path = std::wstring(temp) + found.cFileName;
		AuthorityJournal journal;
		DWORD error = ERROR_SUCCESS;
		if (recoverOneAuthorityJournal(path, journal, error) != JournalRecovery::Failed) continue;
		if (unrecovered) ++*unrecovered;
		const bool parsed = !journal.profileName.empty();
		reportUnrecoveredAuthority(path, parsed ? "reclaim" : "read", error, parsed ? &journal : nullptr);
	} while (FindNextFileW(search.value, &found));
	return GetLastError() == ERROR_NO_MORE_FILES;
}

std::wstring fullPath(const std::wstring& input) {
	DWORD needed = GetFullPathNameW(input.c_str(), 0, nullptr, nullptr);
	if (!needed) return {};
	std::wstring out(needed, L'\0');
	DWORD written = GetFullPathNameW(input.c_str(), needed, out.data(), nullptr);
	if (!written || written >= needed) return {};
	out.resize(written);
	return out;
}

bool isReparsePoint(const std::wstring& path) {
	DWORD attributes = GetFileAttributesW(path.c_str());
	return attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
}

bool scopeHasPath(const AclScope& scope, const std::wstring& path) {
	for (const auto& record : scope.saved) {
		if (_wcsicmp(record->path.c_str(), path.c_str()) == 0) return true;
	}
	return false;
}

bool saveAndApplyAcl(const std::wstring& rawPath, PSID sid, DWORD accessMask, ACCESS_MODE mode,
	DWORD inheritance, AclScope& scope) {
	const std::wstring path = fullPath(rawPath);
	if (path.empty() || isReparsePoint(path)) {
		SetLastError(ERROR_ACCESS_DENIED);
		return false;
	}
	// The first snapshot of a path is the pre-helper DACL; restoring it once is enough. A root that
	// repeats (policy cwd == spawn cwd) still gets the ACE applied but no second snapshot.
	const bool alreadySaved = scopeHasPath(scope, path);
	auto record = std::make_unique<SavedSecurity>();
	record->path = path;
	DWORD status = GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
		nullptr, nullptr, &record->dacl, nullptr, &record->descriptor);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(record->descriptor, &control, &revision)) return false;
	record->daclProtected = (control & SE_DACL_PROTECTED) != 0;
	EXPLICIT_ACCESSW entry{};
	entry.grfAccessPermissions = accessMask;
	entry.grfAccessMode = mode;
	entry.grfInheritance = inheritance;
	entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
	entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
	entry.Trustee.ptstrName = static_cast<LPWSTR>(sid);
	PACL next = nullptr;
	status = SetEntriesInAclW(1, &entry, record->dacl, &next);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION, nullptr, nullptr, next, nullptr);
	LocalFree(next);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	if (!alreadySaved) scope.saved.push_back(std::move(record));
	return true;
}

bool containsReparsePoint(const std::wstring& rawPath) {
	const std::wstring path = fullPath(rawPath);
	if (path.empty()) return true;
	const size_t rootLength = path.size() >= 3 && path[1] == L':' && path[2] == L'\\' ? 3 : 0;
	if (rootLength == 0) return true;
	for (size_t end = path.find(L'\\', rootLength);; end = path.find(L'\\', end + 1)) {
		const std::wstring component = end == std::wstring::npos ? path : path.substr(0, end);
		if (isReparsePoint(component)) return true;
		if (end == std::wstring::npos) break;
	}
	return false;
}

bool grantWritableRoot(const std::wstring& root, PSID sid, AclScope& scope) {
	if (containsReparsePoint(root)) {
		SetLastError(ERROR_ACCESS_DENIED);
		return false;
	}
	return saveAndApplyAcl(root, sid,
		FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | FILE_GENERIC_WRITE | DELETE, GRANT_ACCESS,
		SUB_CONTAINERS_AND_OBJECTS_INHERIT, scope);
}

bool createWellKnownSidBuffer(WELL_KNOWN_SID_TYPE type, std::vector<unsigned char>& storage,
	PSID& sid) {
	DWORD size = SECURITY_MAX_SID_SIZE;
	storage.resize(size);
	sid = storage.data();
	return CreateWellKnownSid(type, nullptr, sid, &size) != FALSE;
}

constexpr DWORD protectedGitWriteMask = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_ADD_FILE |
	FILE_ADD_SUBDIRECTORY | FILE_DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER;

bool saveAndProtectGitControlSurface(const std::wstring& rawPath, PSID sid, DWORD inheritance,
	AclScope& scope) {
	const std::wstring path = fullPath(rawPath);
	if (path.empty() || isReparsePoint(path)) {
		SetLastError(ERROR_ACCESS_DENIED);
		return false;
	}
	auto record = std::make_unique<SavedSecurity>();
	record->path = path;
	DWORD status = GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
		nullptr, nullptr, &record->dacl, nullptr, &record->descriptor);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(record->descriptor, &control, &revision)) return false;
	record->daclProtected = (control & SE_DACL_PROTECTED) != 0;

	std::vector<unsigned char> allApplicationPackagesStorage;
	PSID allApplicationPackages = nullptr;
	if (!createWellKnownSidBuffer(
			WinBuiltinAnyPackageSid, allApplicationPackagesStorage, allApplicationPackages)) {
		return false;
	}
	SID_IDENTIFIER_AUTHORITY appPackageAuthority = SECURITY_APP_PACKAGE_AUTHORITY;
	LocalSid allRestrictedApplicationPackages;
	if (!AllocateAndInitializeSid(&appPackageAuthority, 2, 2, 2,
			0, 0, 0, 0, 0, 0,
			&allRestrictedApplicationPackages.value)) {
		return false;
	}
	LPWSTR allApplicationPackagesText = nullptr;
	LPWSTR allRestrictedApplicationPackagesText = nullptr;
	if (!ConvertSidToStringSidW(allApplicationPackages, &allApplicationPackagesText) ||
		!ConvertSidToStringSidW(allRestrictedApplicationPackages,
			&allRestrictedApplicationPackagesText)) {
		const DWORD error = GetLastError();
		if (allApplicationPackagesText) LocalFree(allApplicationPackagesText);
		if (allRestrictedApplicationPackagesText) LocalFree(allRestrictedApplicationPackagesText);
		SetLastError(error);
		return false;
	}
	const bool packageSidIdentitiesMatch =
		wcscmp(allApplicationPackagesText, L"S-1-15-2-1") == 0 &&
		wcscmp(allRestrictedApplicationPackagesText, L"S-1-15-2-2") == 0;
	LocalFree(allApplicationPackagesText);
	LocalFree(allRestrictedApplicationPackagesText);
	if (!packageSidIdentitiesMatch) {
		SetLastError(ERROR_INVALID_SID);
		return false;
	}

	const DWORD explicitReadAceCapacity =
		static_cast<DWORD>(sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(sid));
	std::vector<unsigned char> aclStorage(record->dacl
		? record->dacl->AclSize + explicitReadAceCapacity
		: sizeof(ACL) + explicitReadAceCapacity);
	PACL filtered = reinterpret_cast<PACL>(aclStorage.data());
	if (!InitializeAcl(filtered, static_cast<DWORD>(aclStorage.size()), ACL_REVISION)) return false;
	for (DWORD index = 0; record->dacl && index < record->dacl->AceCount; ++index) {
		void* rawAce = nullptr;
		if (!GetAce(record->dacl, index, &rawAce)) return false;
		const auto* header = static_cast<ACE_HEADER*>(rawAce);
		PSID aceSid = nullptr;
		DWORD aceMask = 0;
		if (header->AceType == ACCESS_ALLOWED_ACE_TYPE) {
			const auto* allowed = static_cast<ACCESS_ALLOWED_ACE*>(rawAce);
			aceSid = reinterpret_cast<PSID>(const_cast<DWORD*>(&allowed->SidStart));
			aceMask = allowed->Mask;
		}
		const bool inherited = (header->AceFlags & INHERITED_ACE) != 0;
		const bool profileAce = aceSid && EqualSid(aceSid, sid);
		const bool packageGroupAce = aceSid &&
			(EqualSid(aceSid, allApplicationPackages) ||
				EqualSid(aceSid, allRestrictedApplicationPackages));
		if (inherited && (profileAce || (packageGroupAce && (aceMask & protectedGitWriteMask) != 0))) {
			continue;
		}
		if (!AddAce(filtered, ACL_REVISION, MAXDWORD, rawAce, header->AceSize)) return false;
	}
	EXPLICIT_ACCESSW readEntry{};
	readEntry.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
	readEntry.grfAccessMode = GRANT_ACCESS;
	readEntry.grfInheritance = inheritance;
	readEntry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
	readEntry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
	readEntry.Trustee.ptstrName = static_cast<LPWSTR>(sid);
	PACL protectedDacl = nullptr;
	status = SetEntriesInAclW(1, &readEntry, filtered, &protectedDacl);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr,
		protectedDacl, nullptr);
	LocalFree(protectedDacl);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	scope.saved.push_back(std::move(record));
	return true;
}

bool collectExistingHookDescendants(const std::wstring& directory,
	std::vector<std::pair<std::wstring, bool>>& descendants) {
	WIN32_FIND_DATAW entry{};
	FindHandle search;
	search.value = FindFirstFileW((directory + L"\\*").c_str(), &entry);
	if (search.value == INVALID_HANDLE_VALUE) {
		return GetLastError() == ERROR_FILE_NOT_FOUND;
	}
	do {
		if (wcscmp(entry.cFileName, L".") == 0 || wcscmp(entry.cFileName, L"..") == 0) continue;
		const std::wstring path = directory + L"\\" + entry.cFileName;
		if ((entry.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
			SetLastError(ERROR_ACCESS_DENIED);
			return false;
		}
		const bool isDirectory = (entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
		descendants.emplace_back(path, isDirectory);
		if (isDirectory && !collectExistingHookDescendants(path, descendants)) return false;
	} while (FindNextFileW(search.value, &entry));
	return GetLastError() == ERROR_NO_MORE_FILES;
}

bool protectGitControlSurface(const std::wstring& path, PSID sid, AclScope& scope) {
	const DWORD attributes = GetFileAttributesW(path.c_str());
	if (attributes == INVALID_FILE_ATTRIBUTES) return true;
	if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
		SetLastError(ERROR_ACCESS_DENIED);
		return false;
	}
	if ((attributes & FILE_ATTRIBUTE_DIRECTORY) == 0)
		return saveAndProtectGitControlSurface(path, sid, NO_INHERITANCE, scope);
	std::vector<std::pair<std::wstring, bool>> descendants;
	if (!collectExistingHookDescendants(path, descendants)) return false;
	if (!saveAndProtectGitControlSurface(path, sid, SUB_CONTAINERS_AND_OBJECTS_INHERIT, scope)) return false;
	for (const auto& [descendant, isDirectory] : descendants) {
		const DWORD inheritance = isDirectory ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
		if (!saveAndProtectGitControlSurface(descendant, sid, inheritance, scope)) return false;
	}
	return true;
}

bool makePipe(Handle& parentRead, Handle& childWrite) {
	SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
	if (!CreatePipe(&parentRead.value, &childWrite.value, &sa, 0)) return false;
	return SetHandleInformation(parentRead.value, HANDLE_FLAG_INHERIT, 0) != FALSE;
}

struct ForwardContext {
	HANDLE source;
	HANDLE destination;
};

DWORD WINAPI forwardPipe(LPVOID value) {
	std::unique_ptr<ForwardContext> context(static_cast<ForwardContext*>(value));
	char buffer[16 * 1024];
	DWORD read = 0;
	while (ReadFile(context->source, buffer, sizeof(buffer), &read, nullptr) && read > 0) {
		DWORD offset = 0;
		while (offset < read) {
			DWORD written = 0;
			if (!WriteFile(context->destination, buffer + offset, read - offset, &written, nullptr)) return 0;
			offset += written;
		}
	}
	return 0;
}



int reportWatcherFailure(const wchar_t* operation, DWORD win32 = GetLastError()) {
	writeControl("{\"ok\":false,\"code\":\"LOWBOX_WATCHER_RUNTIME\",\"operation\":\"" +
		jsonEscape(utf8(operation)) + "\",\"win32\":" + std::to_string(win32) +
		",\"message\":\"" + jsonEscape(utf8(windowsMessage(win32))) + "\"}");
	return 125;
}

using AuthorityCleanupReporter = void (*)(const wchar_t*, DWORD, HRESULT);

bool closeWatcherLowboxHandles(HANDLE& childHandle, HANDLE& jobHandle,
	AuthorityCleanupReporter reportFailure) {
	bool closed = true;
	if (!CloseHandle(childHandle)) {
		const DWORD error = GetLastError();
		reportFailure(L"close child handle", error, S_OK);
		closed = false;
	}
	childHandle = nullptr;
	if (!CloseHandle(jobHandle)) {
		const DWORD error = GetLastError();
		reportFailure(L"close job handle", error, S_OK);
		closed = false;
	}
	jobHandle = nullptr;
	return closed;
}

// Opens one non-inheritable handle per path listed in pinsPath (one UTF-8 path per line). The
// handles omit FILE_SHARE_DELETE, so while they are open no process can delete, rename, or
// replace the pinned entries. A missing pins file or a vanished path pins nothing.
bool openGitPins(const std::wstring& pinsPath, std::vector<Handle>& pins) {
	std::ifstream input(pinsPath, std::ios::binary);
	if (!input) return true;
	for (std::string line; std::getline(input, line);) {
		if (!line.empty() && line.back() == '\r') line.pop_back();
		if (line.empty()) continue;
		const std::wstring path = wide(line);
		Handle pin;
		// FILE_READ_DATA is required: an attributes-only handle is exempt from share-mode checks,
		// so it would not block a delete or rename at all.
		pin.value = CreateFileW(path.c_str(), FILE_READ_DATA | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
			nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
		if (pin.value == INVALID_HANDLE_VALUE) {
			pin.value = nullptr;
			const DWORD error = GetLastError();
			if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) continue;
			return false;
		}
		pins.push_back(std::move(pin));
	}
	return true;
}
// Writes the pin list for one spawn: each existing protected surface, every ancestor component of
// it up to the volume root, and the immediate entries of protected directories (existing hooks).
bool writeGitPins(const std::wstring& pinsPath, const std::vector<std::wstring>& gitProtected) {
	std::ofstream output(pinsPath, std::ios::binary | std::ios::trunc);
	if (!output) return false;
	std::vector<std::wstring> written;
	const auto emit = [&](const std::wstring& path) {
		std::wstring lowered = path;
		for (auto& ch : lowered) ch = static_cast<wchar_t>(towlower(ch));
		for (const auto& seen : written) {
			if (seen == lowered) return;
		}
		written.push_back(lowered);
		output << utf8(path) << "\n";
	};
	for (const auto& raw : gitProtected) {
		const std::wstring path = fullPath(raw);
		const DWORD attributes = GetFileAttributesW(path.c_str());
		if (path.empty() || attributes == INVALID_FILE_ATTRIBUTES) continue;
		emit(path);
		// Pin every ancestor (.git, <commondir>\worktrees, the commondir, up past the writable root):
		// `ren .git x && mkdir .git` or `ren worktrees w2 && mkdir worktrees\<name>` would otherwise
		// swap in an attacker-controlled config or commondir pointer beside the pinned children.
		std::wstring parent = path;
		while (parent.size() > 3 && parent.back() == L'\\') parent.pop_back();
		for (size_t slash = parent.find_last_of(L'\\'); slash != std::wstring::npos && slash > 2;
			slash = parent.find_last_of(L'\\', slash - 1)) {
			const std::wstring container = parent.substr(0, slash);
			if (GetFileAttributesW(container.c_str()) != INVALID_FILE_ATTRIBUTES) emit(container);
		}
		if (!(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) continue;
		WIN32_FIND_DATAW entry{};
		HANDLE find = FindFirstFileW((path + L"\\*").c_str(), &entry);
		if (find == INVALID_HANDLE_VALUE) continue;
		do {
			const std::wstring name = entry.cFileName;
			if (name == L"." || name == L"..") continue;
			emit(path + L"\\" + name);
		} while (FindNextFileW(find, &entry));
		FindClose(find);
	}
	return output.good();
}

int runCleanupWatcher(const std::wstring& journalPath, DWORD ownerPid,
	ULONGLONG expectedOwnerCreationTime, HANDLE jobHandle, HANDLE childHandle, HANDLE controlRead,
	HANDLE reportWrite, HANDLE readyEvent, HANDLE authorityEvent, HANDLE authorityArmedEvent) {
	WatcherTerminalReport report{LOWBOX_WATCHER_REPORT_MAGIC, 125, 1, ERROR_SUCCESS, S_OK, {}};
	auto sendReport = [&]() {
		DWORD written = 0;
		return WriteFile(reportWrite, &report, sizeof(report), &written, nullptr) && written == sizeof(report);
	};
	auto failWatcher = [&](const wchar_t* operation, DWORD win32 = GetLastError(), HRESULT hresult = S_OK) {
		report.cleanupResult = 1;
		report.win32 = win32;
		report.hresult = hresult;
		wcsncpy_s(report.operation, operation, _TRUNCATE);
		sendReport();
		return 125;
	};
	auto failCleanup = [&](const AuthorityCleanupFailure& failure) {
		return failWatcher(failure.operation.c_str(), failure.win32, failure.hresult);
	};
	wchar_t neverArms[2]{};
	if (GetEnvironmentVariableW(L"BOUND_LOWBOX_TEST_WATCHER_NEVER_ARMS", neverArms, 2) > 0) {
		Sleep(LOWBOX_WATCHER_TIMEOUT_MS * 2);
		return failWatcher(L"watcher never arms", ERROR_TIMEOUT);
	}
	Handle owner;
	owner.value = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, ownerPid);
	if (!owner.value) return failWatcher(L"OpenProcess(owner)");
	ULONGLONG ownerCreationTime = 0;
	if (!processCreationTime(owner.value, ownerCreationTime)) return failWatcher(L"GetProcessTimes(owner)");
	if (ownerCreationTime != expectedOwnerCreationTime) {
		return failWatcher(L"owner creation time validation", ERROR_INVALID_DATA);
	}
	if (!SetEvent(readyEvent)) return failWatcher(L"SetEvent(ready)");
	const DWORD authorityWait = WaitForSingleObject(authorityEvent, INFINITE);
	if (authorityWait != WAIT_OBJECT_0) {
		return failWatcher(L"WaitForSingleObject(authority)",
			authorityWait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_STATE);
	}
	DWORD watcherPid = GetCurrentProcessId();
	ULONGLONG watcherCreationTime = 0;
	if (!processCreationTime(GetCurrentProcess(), watcherCreationTime)) {
		return failWatcher(L"GetProcessTimes(watcher)");
	}
	if (!activateAuthorityJournalWatcher(journalPath, watcherPid, watcherCreationTime)) {
		return failWatcher(L"activateAuthorityJournalWatcher");
	}
	// Pin protected Git surfaces before arming: these handles omit FILE_SHARE_DELETE, so the
	// kernel's share check rejects every delete, rename, or move-over of them (even via a
	// parent's FILE_DELETE_CHILD) for as long as the sandboxed job lives.
	std::vector<Handle> pins;
	if (!openGitPins(journalPath + L".pins", pins)) return failWatcher(L"openGitPins");
	if (!SetEvent(authorityArmedEvent)) return failWatcher(L"SetEvent(authority-armed)");
	HANDLE lifecycleSignals[] = {childHandle, owner.value};
	bool terminateJob = false;
	bool controlPipeOpen = true;
	for (;;) {
		const DWORD lifecycleWait = WaitForMultipleObjects(2, lifecycleSignals, FALSE,
			controlPipeOpen ? 25 : INFINITE);
		if (lifecycleWait == WAIT_OBJECT_0) break;
		if (lifecycleWait == WAIT_OBJECT_0 + 1) {
			terminateJob = true;
			break;
		}
		if (lifecycleWait != WAIT_TIMEOUT) {
			return failWatcher(L"WaitForMultipleObjects(lifecycleSignals)",
				lifecycleWait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_STATE);
		}
		DWORD controlBytes = 0;
		if (!PeekNamedPipe(controlRead, nullptr, 0, nullptr, &controlBytes, nullptr)) {
			const DWORD controlError = GetLastError();
			if (controlError == ERROR_BROKEN_PIPE) {
				controlPipeOpen = false;
				continue;
			}
			return failWatcher(L"PeekNamedPipe(control)", controlError);
		}
		if (controlBytes == 0) continue;
		char controlBuffer[16]{};
		DWORD bytesRead = 0;
		if (!ReadFile(controlRead, controlBuffer, sizeof(controlBuffer), &bytesRead, nullptr)) {
			return failWatcher(L"ReadFile(control)");
		}
		const std::string controlFrame(controlBuffer, bytesRead);
		const char cancelFrame[] = "CANCEL\n";
		if (controlFrame != cancelFrame) {
			return failWatcher(L"ReadFile(control): invalid frame", ERROR_INVALID_DATA);
		}
		terminateJob = true;
		break;
	}
	if (terminateJob && !TerminateJobObject(jobHandle, 125) &&
		WaitForSingleObject(childHandle, 0) != WAIT_OBJECT_0) {
		return failWatcher(L"TerminateJobObject");
	}
	const DWORD childWait = WaitForSingleObject(childHandle, INFINITE);
	if (childWait != WAIT_OBJECT_0) {
		return failWatcher(L"WaitForSingleObject(child)",
			childWait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_STATE);
	}
	if (!GetExitCodeProcess(childHandle, &report.childExitCode)) {
		return failWatcher(L"GetExitCodeProcess(child)");
	}
	if (!waitForJobTreeDeath(jobHandle, childHandle, INFINITE)) return failWatcher(L"waitForJobTreeDeath");
	pins.clear();
	DeleteFileW((journalPath + L".pins").c_str());
	DWORD childPid = GetProcessId(childHandle);
	ULONGLONG childCreationTime = 0;
	const bool jobTreeDeathProof = childPid != 0 && processCreationTime(childHandle, childCreationTime);
	if (!jobTreeDeathProof) return failWatcher(L"GetProcessTimes(child)");
	AuthorityRecoveryLock recoveryLock(journalPath);
	if (!recoveryLock) return failWatcher(L"AuthorityRecoveryLock");
	if (!markAuthorityJournalRecoverableLocked(journalPath, childPid, childCreationTime,
		jobTreeDeathProof)) return failWatcher(L"markAuthorityJournalRecoverableLocked");
	AuthorityJournal cleanup;
	if (!readAuthorityJournal(journalPath, cleanup)) return failWatcher(L"read authority journal");
	if (!validateRecoverableAuthorityJournal(journalPath, cleanup)) {
		return failWatcher(L"validate authority journal", ERROR_INVALID_DATA);
	}
	if (!closeWatcherLowboxHandles(childHandle, jobHandle, reportAuthorityCleanupFailure)) {
		return failWatcher(L"CloseHandle(lowbox authority)");
	}
	AuthorityCleanupFailure cleanupFailure;
	if (!cleanupRecoverableAuthorityLocked(journalPath, cleanup, &cleanupFailure)) {
		return failCleanup(cleanupFailure);
	}
	report.cleanupResult = 0;
	report.win32 = ERROR_SUCCESS;
	report.hresult = S_OK;
	report.operation[0] = L'\0';
	if (!sendReport()) return 125;
	return 0;
}

void traceStage(const wchar_t* stage) {
	wchar_t path[MAX_PATH]{};
	if (!GetEnvironmentVariableW(L"BOUND_LOWBOX_TRACE", path, MAX_PATH)) return;
	std::ofstream out(path, std::ios::app | std::ios::binary);
	out << GetTickCount64() << " " << utf8(stage) << "\n";
}

WatcherStartResult startCleanupWatcher(const std::wstring& executable, const std::wstring& journalPath,
	const std::wstring& profileName, HANDLE jobHandle, HANDLE childProcess, HANDLE& watcherProcess) {
	traceStage(L"sw-enter");
	AuthorityRecoveryLock transferLock(journalPath);
	traceStage(L"sw-locked");
	if (!transferLock) return {WatcherStartOutcome::FailedPreTransfer, GetLastError()};
	Handle controlRead;
	Handle controlWrite;
	Handle watcherReportRead;
	Handle watcherReportWrite;
	SECURITY_ATTRIBUTES pipeSecurity{sizeof(pipeSecurity), nullptr, TRUE};
	SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
	if (!CreatePipe(&controlRead.value, &controlWrite.value, &pipeSecurity, 0) ||
		!SetHandleInformation(controlWrite.value, HANDLE_FLAG_INHERIT, 0) ||
		!SetHandleInformation(controlRead.value, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) ||
		!CreatePipe(&watcherReportRead.value, &watcherReportWrite.value, &pipeSecurity, 0) ||
		!SetHandleInformation(watcherReportRead.value, HANDLE_FLAG_INHERIT, 0) ||
		!SetHandleInformation(watcherReportWrite.value, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
		return {WatcherStartOutcome::FailedPreTransfer, GetLastError()};
	}
	Handle readyEvent;
	readyEvent.value = CreateEventW(&inherit, TRUE, FALSE, nullptr);
	Handle authorityEvent;
	authorityEvent.value = CreateEventW(&inherit, TRUE, FALSE, nullptr);
	Handle authorityArmedEvent;
	authorityArmedEvent.value = CreateEventW(&inherit, TRUE, FALSE, nullptr);
	if (!readyEvent.value || !authorityEvent.value || !authorityArmedEvent.value) {
		return {WatcherStartOutcome::FailedPreTransfer, GetLastError()};
	}

	const DWORD ownerPid = GetCurrentProcessId();
	ULONGLONG ownerCreationTime = 0;
	if (!processCreationTime(GetCurrentProcess(), ownerCreationTime)) {
		return {WatcherStartOutcome::FailedPreTransfer, GetLastError()};
	}
	const DWORD childPid = GetProcessId(childProcess);
	ULONGLONG childCreationTime = 0;
	if (childPid == 0 || !processCreationTime(childProcess, childCreationTime)) {
		return {WatcherStartOutcome::FailedPreTransfer, GetLastError()};
	}
	Handle inheritedJob;
	Handle inheritedChild;
	if (!DuplicateHandle(GetCurrentProcess(), jobHandle, GetCurrentProcess(), &inheritedJob.value, 0,
		TRUE, DUPLICATE_SAME_ACCESS)) {
		return {WatcherStartOutcome::FailedPreTransfer, GetLastError()};
	}
	if (!DuplicateHandle(GetCurrentProcess(), childProcess, GetCurrentProcess(), &inheritedChild.value, 0,
		TRUE, DUPLICATE_SAME_ACCESS)) {
		return {WatcherStartOutcome::FailedPreTransfer, GetLastError()};
	}
	std::wstring commandLine = quoteArgument(executable) + L" cleanup-watch --journal " +
		quoteArgument(journalPath) + L" --owner-pid " + std::to_wstring(ownerPid) +
		L" --owner-created " + std::to_wstring(ownerCreationTime) +
		L" --job-handle " + std::to_wstring(reinterpret_cast<uintptr_t>(inheritedJob.value)) +
		L" --child-handle " + std::to_wstring(reinterpret_cast<uintptr_t>(inheritedChild.value)) +
		L" --control-read-handle " + std::to_wstring(reinterpret_cast<uintptr_t>(controlRead.value)) +
		L" --report-write-handle " +
		std::to_wstring(reinterpret_cast<uintptr_t>(watcherReportWrite.value)) +
		L" --ready-handle " + std::to_wstring(reinterpret_cast<uintptr_t>(readyEvent.value)) +
		L" --authority-handle " + std::to_wstring(reinterpret_cast<uintptr_t>(authorityEvent.value)) +
		L" --authority-armed-handle " +
		std::to_wstring(reinterpret_cast<uintptr_t>(authorityArmedEvent.value)) +
		L" --test-namespace " + quoteArgument(testNamespace);

	HANDLE inherited[] = {inheritedJob.value, inheritedChild.value, controlRead.value,
		watcherReportWrite.value, readyEvent.value, authorityEvent.value, authorityArmedEvent.value};
	SIZE_T bytes = 0;
	InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
	AttributeList attributes;
	attributes.value = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, bytes));
	if (!attributes.value || !InitializeProcThreadAttributeList(attributes.value, 1, 0, &bytes)) {
		return {WatcherStartOutcome::FailedPreTransfer, GetLastError()};
	}
	if (!UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited,
			sizeof(inherited), nullptr, nullptr)) {
		const DWORD error = GetLastError();
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_WATCHER_START\",\"operation\":\"UpdateProcThreadAttribute(watcher handles)\",\"win32\":" +
			std::to_string(error) + "}");
		return {WatcherStartOutcome::FailedPreTransfer, error};
	}
	STARTUPINFOEXW startup{};
	startup.StartupInfo.cb = sizeof(startup);
	startup.lpAttributeList = attributes.value;
	PROCESS_INFORMATION process{};
	if (!CreateProcessW(executable.c_str(), commandLine.data(), nullptr, nullptr, TRUE,
		CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr, &startup.StartupInfo, &process)) {
		const DWORD error = GetLastError();
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_WATCHER_START\",\"operation\":\"CreateProcessW(cleanup watcher)\",\"win32\":" +
			std::to_string(error) + "}");
		return {WatcherStartOutcome::FailedPreTransfer, error};
	}
	CloseHandle(process.hThread);
	watcherProcess = process.hProcess;
	// The watcher owns these duplicates after CreateProcess succeeds. Closing the parent's copies is
	// required before fixture teardown can prove every authority handle has drained.
	inheritedJob.reset();
	inheritedChild.reset();
	ULONGLONG watcherCreationTime = 0;

	auto cancelPreTransferWatcherAndObserve = [&](DWORD failure) -> WatcherStartResult {
		// ARMED has not been acknowledged. This is launch rollback, not the post-arm CANCEL protocol.
		// The exact watcher must stop before the recovery mutex can normalize or tear down authority.
		TerminateProcess(watcherProcess, 125);
		const DWORD watcherWait = WaitForSingleObject(watcherProcess, LOWBOX_WATCHER_TIMEOUT_MS);
		const bool watcherStopped = watcherWait == WAIT_OBJECT_0;
		FailedHandoffResolution resolution = FailedHandoffResolution::IndeterminateWatcherOwned;
		if (watcherStopped) {
			resolution = resolveFailedHandoffJournal(journalPath, profileName, ownerPid,
				ownerCreationTime, process.dwProcessId, watcherCreationTime, jobHandle, childProcess);
			CloseHandle(watcherProcess);
			watcherProcess = nullptr;
		}
		if (resolution == FailedHandoffResolution::OwnerAuthorityRetained) {
			return {WatcherStartOutcome::FailedPreTransfer, failure};
		}
		if (resolution == FailedHandoffResolution::OwnerTeardownComplete) {
			return {WatcherStartOutcome::FailedPreTransfer, failure};
		}
		return {WatcherStartOutcome::IndeterminateWatcherOwned,
			watcherWait == WAIT_TIMEOUT ? ERROR_TIMEOUT : failure};
	};

	auto requestArmedWatcherCancelAndObserve = [&](DWORD failure) -> WatcherStartResult {
		const char cancelFrame[] = "CANCEL\n";
		DWORD written = 0;
		const bool cancelSent = WriteFile(controlWrite.value, cancelFrame, sizeof(cancelFrame) - 1,
			&written, nullptr) && written == sizeof(cancelFrame) - 1;
		const DWORD cancelError = cancelSent ? ERROR_SUCCESS : GetLastError();
		controlWrite.reset();
		watcherReportWrite.reset();

		WatcherTerminalReport report{};
		DWORD bytesRead = 0;
		const BOOL reportReadCall =
			ReadFile(watcherReportRead.value, &report, sizeof(report), &bytesRead, nullptr);
		const DWORD reportReadError = reportReadCall ? ERROR_SUCCESS : GetLastError();
		const bool reportRead = reportReadCall && bytesRead == sizeof(report) &&
			report.magic == LOWBOX_WATCHER_REPORT_MAGIC;
		watcherReportRead.reset();
		const HANDLE watcherToClose = watcherProcess;
		const BOOL watcherClosed = CloseHandle(watcherToClose);
		const DWORD watcherCloseError = watcherClosed ? ERROR_SUCCESS : GetLastError();
		watcherProcess = INVALID_HANDLE_VALUE;
		const bool watcherClean = reportRead && report.cleanupResult == 0;
		const char* cancelCode = !cancelSent ? "LOWBOX_WATCHER_CANCEL_WRITE_FAILED"
			: !watcherClosed ? "LOWBOX_WATCHER_HANDLE_CLOSE_FAILED"
			: watcherClean ? "LOWBOX_WATCHER_CANCEL_SENT"
			: reportRead ? "LOWBOX_WATCHER_CLEANUP"
			: "LOWBOX_WATCHER_REPORT_FAILED";
		const std::wstring operation = !watcherClosed ? L"CloseHandle(cleanup watcher)"
			: reportRead ? report.operation : L"ReadFile(watcher report)";
		const DWORD diagnosticWin32 = !cancelSent ? cancelError
			: !watcherClosed ? watcherCloseError
			: reportRead ? report.win32
			: reportReadError;
		const HRESULT diagnosticHresult = reportRead ? report.hresult : S_OK;
		writeControl("{\"ok\":false,\"code\":\"" + std::string(cancelCode) +
			"\",\"operation\":\"" + jsonEscape(utf8(operation)) + "\",\"win32\":" +
			std::to_string(diagnosticWin32) + ",\"hresult\":" +
			std::to_string(static_cast<long long>(diagnosticHresult)) + "}");
		return {watcherClean ? WatcherStartOutcome::FailedAfterWatcherCleanup
			: WatcherStartOutcome::IndeterminateWatcherOwned, failure};
	};

	auto observeFailedArmedWait = [&](DWORD failure) -> WatcherStartResult {
		AuthorityRecoveryLock stateLock(journalPath);
		AuthorityJournal journal;
		if (!stateLock || !readAuthorityJournal(journalPath, journal) ||
			journal.watcherPid != process.dwProcessId ||
			journal.watcherCreationTime != watcherCreationTime) {
			stateLock.release();
			return {WatcherStartOutcome::IndeterminateWatcherOwned, failure};
		}
		if (journal.state == AuthorityJournalState::Active) {
			stateLock.release();
			return requestArmedWatcherCancelAndObserve(failure);
		}
		if (journal.state == AuthorityJournalState::Transferring) {
			stateLock.release();
			return cancelPreTransferWatcherAndObserve(failure);
		}
		stateLock.release();
		return {WatcherStartOutcome::IndeterminateWatcherOwned, failure};
	};
	if (!processCreationTime(watcherProcess, watcherCreationTime)) {
		return cancelPreTransferWatcherAndObserve(GetLastError());
	}
	traceStage(L"sw-spawned");
	const DWORD readyWait = WaitForSingleObject(readyEvent.value, LOWBOX_WATCHER_TIMEOUT_MS);
	traceStage(L"sw-ready");
	if (readyWait != WAIT_OBJECT_0) {
		const DWORD readyError = readyWait == WAIT_TIMEOUT ? ERROR_TIMEOUT : GetLastError();
		return cancelPreTransferWatcherAndObserve(readyError);
	}
	if (!publishAuthorityJournalWatcher(journalPath, process.dwProcessId, watcherCreationTime)) {
		return cancelPreTransferWatcherAndObserve(GetLastError());
	}
	// The journal remains Transferring while the owner grants authority. Once signaling is attempted,
	// the watcher may durably publish Active even if SetEvent or the ARMED acknowledgement is lost.
	// From that point uncertainty is watcher-owned: request CANCEL and never kill the watcher locally.
	transferLock.release();
	if (!SetEvent(authorityEvent.value)) {
		return requestArmedWatcherCancelAndObserve(GetLastError());
	}
	const DWORD authorityWait =
		WaitForSingleObject(authorityArmedEvent.value, LOWBOX_WATCHER_TIMEOUT_MS);
	traceStage(L"sw-armed");
	if (authorityWait != WAIT_OBJECT_0) {
		const DWORD authorityError = authorityWait == WAIT_TIMEOUT ? ERROR_TIMEOUT : GetLastError();
		return observeFailedArmedWait(authorityError);
	}
	watcherControlWrite = controlWrite.release();
	watcherReportWrite.reset();
	::watcherReportRead = watcherReportRead.release();
	return {WatcherStartOutcome::ConfirmedArmed, ERROR_SUCCESS};
}
int selfTestAuthorityJournal() {
	testNamespace = L"journal-self-test";
	const std::wstring profileName = L"Bound.Lowbox.AuthorityJournalSelfTest";
	const std::wstring path = authorityJournalPath(profileName);
	const std::wstring partialPath = path + L".partial";
	DeleteFileW(path.c_str());
	DeleteFileW(partialPath.c_str());

	const auto journalFieldsMatch = [](const AuthorityJournal& parsed,
		const AuthorityJournal& expected) {
		return parsed.state == expected.state && parsed.ownerPid == expected.ownerPid &&
			parsed.ownerCreationTime == expected.ownerCreationTime &&
			parsed.watcherPid == expected.watcherPid &&
			parsed.watcherCreationTime == expected.watcherCreationTime &&
			parsed.childPid == expected.childPid &&
			parsed.childCreationTime == expected.childCreationTime &&
			parsed.jobTreeDeathProof == expected.jobTreeDeathProof &&
			parsed.profileName == expected.profileName &&
			parsed.authorityLines == expected.authorityLines;
	};
	const auto writeLegacyJournal = [&](const AuthorityJournal& candidate) {
		std::ofstream legacy(path, std::ios::binary | std::ios::trunc);
		bool complete = legacy &&
			writeJournalLine(legacy, candidate.state == AuthorityJournalState::Transferring ? L"transferring" :
				candidate.state == AuthorityJournalState::Active ? L"active" : L"recoverable") &&
			writeJournalLine(legacy, std::to_wstring(candidate.ownerPid)) &&
			writeJournalLine(legacy, std::to_wstring(candidate.ownerCreationTime)) &&
			writeJournalLine(legacy, std::to_wstring(candidate.watcherPid)) &&
			writeJournalLine(legacy, std::to_wstring(candidate.watcherCreationTime)) &&
			writeJournalLine(legacy, std::to_wstring(candidate.childPid)) &&
			writeJournalLine(legacy, std::to_wstring(candidate.childCreationTime)) &&
			writeJournalLine(legacy, candidate.jobTreeDeathProof ? L"job-tree-dead" : L"unproven") &&
			writeJournalLine(legacy, candidate.profileName);
		for (const auto& value : candidate.authorityLines) complete = complete && writeJournalLine(legacy, value);
		legacy.flush();
		return complete && legacy.good();
	};
	const auto writeVersionedJournal = [&](const AuthorityJournal& candidate) {
		return rewriteAuthorityJournal(path, candidate, candidate.state, candidate.ownerPid,
			candidate.ownerCreationTime, candidate.watcherPid, candidate.watcherCreationTime,
			candidate.childPid, candidate.childCreationTime, candidate.jobTreeDeathProof);
	};
	const auto roundTrips = [&](const AuthorityJournal& expected, bool legacy) {
		if (!(legacy ? writeLegacyJournal(expected) : writeVersionedJournal(expected))) return false;
		AuthorityJournal parsed;
		return readAuthorityJournal(path, parsed) && journalFieldsMatch(parsed, expected);
	};

	AuthorityJournal active;
	active.state = AuthorityJournalState::Active;
	active.ownerPid = 41;
	active.ownerCreationTime = 42000000001;
	active.watcherPid = 43;
	active.watcherCreationTime = 44000000002;
	active.childPid = 45;
	active.childCreationTime = 46000000003;
	active.profileName = profileName;
	active.authorityLines = {
		L"C:\\authority-self-test-a", L"D:(A;;FA;;;SY)",
		L"C:\\authority-self-test-b", L"D:(A;;FR;;;SY)",
	};
	AuthorityJournal transferring = active;
	transferring.state = AuthorityJournalState::Transferring;
	transferring.watcherPid = 0;
	transferring.watcherCreationTime = 0;
	AuthorityJournal recoverable = active;
	recoverable.state = AuthorityJournalState::Recoverable;
	recoverable.ownerPid = 0;
	recoverable.ownerCreationTime = 0;
	recoverable.watcherPid = 0;
	recoverable.watcherCreationTime = 0;
	recoverable.jobTreeDeathProof = true;

	int code = 1;
	for (const auto& candidate : {transferring, active, recoverable}) {
		if (!roundTrips(candidate, false)) return code;
		++code;
	}
	const AuthorityJournal legacyTransferring = transferring;
	const AuthorityJournal legacyActive = active;
	const AuthorityJournal legacyRecoverable = recoverable;
	for (const auto& candidate : {legacyTransferring, legacyActive, legacyRecoverable}) {
		if (!roundTrips(candidate, true)) return code;
		++code;
	}
	AuthorityJournal removeAce = recoverable;
	removeAce.authorityLines = {
		L"C:\\authority-self-test-ancestor", L"REMOVE-ACE:S-1-15-2-1",
	};
	if (!roundTrips(removeAce, false)) return code;
	++code;

	if (!writeLegacyJournal(active)) return code++;
	AuthorityJournal parsedActive;
	if (!readAuthorityJournal(path, parsedActive) || !journalFieldsMatch(parsedActive, active) ||
		!rewriteAuthorityJournal(path, parsedActive, AuthorityJournalState::Active,
			parsedActive.ownerPid, parsedActive.ownerCreationTime, parsedActive.watcherPid,
			parsedActive.watcherCreationTime, parsedActive.childPid,
			parsedActive.childCreationTime, parsedActive.jobTreeDeathProof)) return code++;
	AuthorityJournal versionedActive;
	if (!readAuthorityJournal(path, versionedActive) ||
		!journalFieldsMatch(versionedActive, active) ||
		!rewriteAuthorityJournal(path, versionedActive, AuthorityJournalState::Recoverable, 0, 0, 0, 0,
			versionedActive.childPid, versionedActive.childCreationTime, true)) return code++;
	AuthorityJournal transitioned;
	if (!readAuthorityJournal(path, transitioned) || !journalFieldsMatch(transitioned, recoverable) ||
		!validateRecoverableAuthorityJournal(path, transitioned) ||
		path != authorityJournalPath(profileName)) return code++;
	const std::wstring parentNamespace = testNamespace;
	testNamespace = L"separate-watcher";
	if (validateRecoverableAuthorityJournal(path, transitioned)) return code++;
	testNamespace = parentNamespace;
	if (!validateRecoverableAuthorityJournal(path, transitioned)) return code++;
	{
		std::ifstream rewritten(path, std::ios::binary);
		std::string versioned((std::istreambuf_iterator<char>(rewritten)),
			std::istreambuf_iterator<char>());
		if (versioned.rfind(utf8(AUTHORITY_JOURNAL_VERSION) + "\n", 0) != 0) return code++;
	}

	if (!writeLegacyJournal(transferring)) return code++;
	AuthorityJournal parsedTransferring;
	if (!readAuthorityJournal(path, parsedTransferring) ||
		!journalFieldsMatch(parsedTransferring, transferring) ||
		!rewriteAuthorityJournal(path, parsedTransferring, AuthorityJournalState::Transferring,
			parsedTransferring.ownerPid, parsedTransferring.ownerCreationTime,
			parsedTransferring.watcherPid, parsedTransferring.watcherCreationTime,
			parsedTransferring.childPid, parsedTransferring.childCreationTime,
			parsedTransferring.jobTreeDeathProof)) return code++;
	AuthorityJournal transitionedTransferring;
	if (!readAuthorityJournal(path, transitionedTransferring) ||
		!journalFieldsMatch(transitionedTransferring, transferring)) return code++;

	auto malformed = recoverable;
	auto rejectsMalformed = [&](const AuthorityJournal& candidate) {
		if (!writeVersionedJournal(candidate)) return false;
		AuthorityJournal reparsed;
		return readAuthorityJournal(path, reparsed) &&
			!validateRecoverableAuthorityJournal(path, reparsed);
	};
	malformed.state = AuthorityJournalState::Active;
	if (!rejectsMalformed(malformed)) return code++;
	malformed = recoverable;
	malformed.jobTreeDeathProof = false;
	if (!rejectsMalformed(malformed)) return code++;
	malformed = recoverable;
	malformed.ownerPid = 1;
	if (!rejectsMalformed(malformed)) return code++;
	malformed = recoverable;
	malformed.ownerCreationTime = 1;
	if (!rejectsMalformed(malformed)) return code++;
	malformed = recoverable;
	malformed.watcherPid = 1;
	if (!rejectsMalformed(malformed)) return code++;
	malformed = recoverable;
	malformed.watcherCreationTime = 1;
	if (!rejectsMalformed(malformed)) return code++;
	malformed = recoverable;
	malformed.childPid = 0;
	if (!rejectsMalformed(malformed)) return code++;
	malformed = recoverable;
	malformed.childCreationTime = 0;
	if (!rejectsMalformed(malformed)) return code++;
	malformed = recoverable;
	malformed.profileName += L".forged";
	if (!rejectsMalformed(malformed)) return code++;
	if (validateRecoverableAuthorityJournal(path + L".forged", recoverable)) return code++;

	if (!writeVersionedJournal(recoverable)) return code++;
	{
		std::ifstream current(path, std::ios::binary);
		std::string validBody((std::istreambuf_iterator<char>(current)),
			std::istreambuf_iterator<char>());
		const std::string currentVersion = utf8(AUTHORITY_JOURNAL_VERSION) + "\n";
		if (validBody.rfind(currentVersion, 0) != 0) return code++;
		std::ofstream unknownVersion(path, std::ios::binary | std::ios::trunc);
		unknownVersion << "bound-lowbox-authority-v2\n"
			<< validBody.substr(currentVersion.size());
	}
	AuthorityJournal unknownVersion;
	if (readAuthorityJournal(path, unknownVersion)) return code++;
	if (!writeVersionedJournal(recoverable)) return code++;
	{
		std::ifstream current(path, std::ios::binary);
		std::string negativeNumber((std::istreambuf_iterator<char>(current)),
			std::istreambuf_iterator<char>());
		const std::string ownerPid = "recoverable\n0\n";
		const size_t ownerPidOffset = negativeNumber.find(ownerPid);
		if (ownerPidOffset == std::string::npos) return code++;
		negativeNumber.replace(ownerPidOffset, ownerPid.size(), "recoverable\n-1\n");
		std::ofstream malformedNumber(path, std::ios::binary | std::ios::trunc);
		malformedNumber << negativeNumber;
	}
	AuthorityJournal negativeNumber;
	if (readAuthorityJournal(path, negativeNumber)) return code++;
	if (!writeVersionedJournal(recoverable)) return code++;
	{
		std::ifstream current(path, std::ios::binary);
		std::string overflowNumber((std::istreambuf_iterator<char>(current)),
			std::istreambuf_iterator<char>());
		const std::string childPid = "\n" + std::to_string(recoverable.childPid) + "\n";
		const size_t childPidOffset = overflowNumber.find(childPid);
		if (childPidOffset == std::string::npos) return code++;
		overflowNumber.replace(childPidOffset, childPid.size(), "\n4294967296\n");
		std::ofstream malformedNumber(path, std::ios::binary | std::ios::trunc);
		malformedNumber << overflowNumber;
	}
	AuthorityJournal overflowNumber;
	if (readAuthorityJournal(path, overflowNumber)) return code++;
	{
		std::ofstream truncated(path, std::ios::binary | std::ios::trunc);
		truncated << "recoverable\n0\n0\n0\n0\n";
	}
	AuthorityJournal truncated;
	if (readAuthorityJournal(path, truncated)) return code++;
	if (!writeVersionedJournal(recoverable)) return code++;
	{
		std::ofstream extra(path, std::ios::binary | std::ios::app);
		extra << "forged-extra-line\n";
	}
	AuthorityJournal malformedSchema;
	if (readAuthorityJournal(path, malformedSchema)) return code++;

	DeleteFileW(path.c_str());
	DeleteFileW(partialPath.c_str());
	std::cout << "{\"ok\":true}" << std::endl;
	return 0;
}

int inspectCleanupFatal(const wchar_t* phase, unsigned long status) {
	std::wcerr << L"inspect-cleanup phase=" << phase << L" status=" << status << std::endl;
	writeControl("{\"ok\":false,\"code\":\"LOWBOX_INSPECT_CLEANUP_FAILED\",\"phase\":\"" +
		jsonEscape(utf8(phase)) + "\",\"status\":" + std::to_string(status) + "}");
	return 125;
}

}  // namespace

// Host grants. Two device objects refuse every AppContainer open by default:
//  - \\.\NUL: Everyone may read/write, but no ALL APPLICATION PACKAGES ACE exists on some builds
//    (Server 2022; Windows 11 26H2 client already carries it). Git opens /dev/null unconditionally
//    at startup, so without the ACE no git command runs (#331).
//  - \\.\MountPointManager: GetFinalPathNameByHandleW(VOLUME_NAME_DOS), which Git for Windows'
//    getcwd uses, asks the mount manager for the DOS volume name. Without access the call fails
//    with ERROR_ACCESS_DENIED and git reports "Unable to read current working directory" (#338).
//    The grant is FILE_GENERIC_EXECUTE (FX), the mask Everyone and Restricted already hold.
// Directories also block path resolution: <SystemDrive>:\ and <SystemDrive>:\Users (profiles live
// under C:\Users\<user>) and the root of every other fixed drive (a workspace on P:\bound needs
// P:\; Node's realpathSync lstats the drive root, #1108). Those are owned by
// TrustedInstaller/SYSTEM or carry admin-only WRITE_DAC, so an unelevated per-spawn
// grantAncestorTraverse cannot add its ACE. setup-host adds one non-inheritable list/traverse
// ACE for ALL APPLICATION PACKAGES on each, which grantAncestorTraverse then finds.
// Device ACEs live until reboot; directory ACEs persist. Writing them needs WRITE_DAC, which
// BUILTIN\Administrators holds only in an elevated token. An unelevated helper records missing
// grants in readiness JSON instead of failing silently; `bound-lowbox setup-host` (run elevated,
// or by the boot-time task `boundless --setup-sandbox` registers) adds them, and `check-host`
// reports their state without mutating anything.
constexpr DWORD nullDeviceAppContainerAccess = FILE_GENERIC_READ | FILE_GENERIC_WRITE;
constexpr DWORD mountManagerAppContainerAccess = FILE_GENERIC_EXECUTE;
// List-only rights an AppContainer needs on each ancestor of a granted root so path resolution
// (GetLongPathNameW, getcwd) can walk it. No inheritance: children of the ancestor are untouched.
// FILE_LIST_DIRECTORY is deliberately absent: the sandbox may resolve a path through an
// ancestor such as %USERPROFILE% or Documents but not enumerate its siblings.
constexpr DWORD ancestorTraverseAccess = FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE;

std::vector<std::wstring> missingGrants;

bool daclGrantsSid(PACL dacl, PSID sid, DWORD mask) {
	if (!dacl) return true;
	for (DWORD index = 0; index < dacl->AceCount; ++index) {
		LPVOID ace = nullptr;
		if (!GetAce(dacl, index, &ace)) continue;
		const auto* header = static_cast<ACE_HEADER*>(ace);
		if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || (header->AceFlags & INHERIT_ONLY_ACE)) continue;
		auto* allowed = static_cast<ACCESS_ALLOWED_ACE*>(ace);
		if (EqualSid(reinterpret_cast<PSID>(&allowed->SidStart), sid) &&
			(allowed->Mask & mask) == mask) return true;
	}
	return false;
}

enum class DeviceGrant { Present, Granted, Missing };

const char* deviceGrantName(DeviceGrant grant) {
	return grant == DeviceGrant::Present ? "present" : grant == DeviceGrant::Granted ? "granted" : "missing";
}

DeviceGrant ensureDeviceAppContainerAccess(const wchar_t* device, DWORD mask, bool mutate) {
	std::vector<unsigned char> allApplicationPackagesStorage;
	PSID allApplicationPackages = nullptr;
	if (!createWellKnownSidBuffer(WinBuiltinAnyPackageSid, allApplicationPackagesStorage,
		allApplicationPackages)) return DeviceGrant::Missing;
	const DWORD share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
	Handle handle;
	bool canWriteDacl = false;
	if (mutate) {
		handle.value = CreateFileW(device, READ_CONTROL | WRITE_DAC, share, nullptr, OPEN_EXISTING, 0, nullptr);
		canWriteDacl = handle.value != INVALID_HANDLE_VALUE;
	}
	if (!canWriteDacl) {
		handle.value = CreateFileW(device, READ_CONTROL, share, nullptr, OPEN_EXISTING, 0, nullptr);
		if (handle.value == INVALID_HANDLE_VALUE) return DeviceGrant::Missing;
	}
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	if (GetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl,
		nullptr, &descriptor) != ERROR_SUCCESS) return DeviceGrant::Missing;
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	if (daclGrantsSid(dacl, allApplicationPackages, mask)) return DeviceGrant::Present;
	if (!canWriteDacl) return DeviceGrant::Missing;
	EXPLICIT_ACCESS_W access{};
	access.grfAccessPermissions = mask;
	access.grfAccessMode = GRANT_ACCESS;
	access.grfInheritance = NO_INHERITANCE;
	access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
	access.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
	access.Trustee.ptstrName = static_cast<LPWSTR>(allApplicationPackages);
	PACL next = nullptr;
	if (SetEntriesInAclW(1, &access, dacl, &next) != ERROR_SUCCESS) return DeviceGrant::Missing;
	const DWORD status = SetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr,
		nullptr, next, nullptr);
	LocalFree(next);
	return status == ERROR_SUCCESS ? DeviceGrant::Granted : DeviceGrant::Missing;
}

DeviceGrant ensureDirectoryAppContainerTraverse(const std::wstring& path, bool mutate) {
	std::vector<unsigned char> allApplicationPackagesStorage;
	PSID allApplicationPackages = nullptr;
	if (!createWellKnownSidBuffer(WinBuiltinAnyPackageSid, allApplicationPackagesStorage,
		allApplicationPackages)) return DeviceGrant::Missing;
	Handle handle;
	bool canWriteDacl = mutate && openForDacl(path, READ_CONTROL | WRITE_DAC, handle);
	if (!canWriteDacl && !openForDacl(path, READ_CONTROL, handle)) return DeviceGrant::Missing;
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	if (GetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl,
		nullptr, &descriptor) != ERROR_SUCCESS) return DeviceGrant::Missing;
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	if (daclGrantsSid(dacl, allApplicationPackages, ancestorTraverseAccess)) return DeviceGrant::Present;
	if (!canWriteDacl) return DeviceGrant::Missing;
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return DeviceGrant::Missing;
	EXPLICIT_ACCESS_W access{};
	access.grfAccessPermissions = ancestorTraverseAccess;
	access.grfAccessMode = GRANT_ACCESS;
	access.grfInheritance = NO_INHERITANCE;
	access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
	access.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
	access.Trustee.ptstrName = static_cast<LPWSTR>(allApplicationPackages);
	PACL next = nullptr;
	if (SetEntriesInAclW(1, &access, dacl, &next) != ERROR_SUCCESS) return DeviceGrant::Missing;
	const bool written = writeDaclInPlace(handle, next, control);
	LocalFree(next);
	return written ? DeviceGrant::Granted : DeviceGrant::Missing;
}

std::wstring systemDrive() {
	wchar_t drive[MAX_PATH]{};
	const DWORD length = GetEnvironmentVariableW(L"SystemDrive", drive, MAX_PATH);
	if (!length || length >= MAX_PATH) return L"C:";
	return std::wstring(drive, length);
}

// Fixed local drives other than the system drive, as "X:" (#1108). A drive whose root cannot
// be queried for a reason other than access (a locked or absent volume) is skipped rather than
// reported missing, so it cannot fail setup-host.
std::vector<std::wstring> fixedNonSystemDrives() {
	std::vector<std::wstring> drives;
	const std::wstring system = systemDrive();
	const DWORD mask = GetLogicalDrives();
	for (int index = 0; index < 26; ++index) {
		if (!(mask & (1u << index))) continue;
		const std::wstring drive{static_cast<wchar_t>(L'A' + index), L':'};
		if (_wcsicmp(drive.c_str(), system.c_str()) == 0) continue;
		const std::wstring root = drive + L"\\";
		if (GetDriveTypeW(root.c_str()) != DRIVE_FIXED) continue;
		if (GetFileAttributesW(root.c_str()) == INVALID_FILE_ATTRIBUTES &&
			GetLastError() != ERROR_ACCESS_DENIED) continue;
		drives.push_back(drive);
	}
	return drives;
}

struct HostGrants {
	DeviceGrant nul;
	DeviceGrant mountPointManager;
	DeviceGrant systemDriveRoot;
	DeviceGrant usersRoot;
	std::vector<std::pair<std::wstring, DeviceGrant>> driveRoots;
};

HostGrants ensureHostDeviceGrants(bool mutate) {
	const std::wstring drive = systemDrive();
	const std::wstring users = drive + L"\\Users";
	const DWORD usersAttributes = GetFileAttributesW(users.c_str());
	const bool usersExists = usersAttributes != INVALID_FILE_ATTRIBUTES &&
		(usersAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
	HostGrants grants{
		ensureDeviceAppContainerAccess(L"\\\\.\\NUL", nullDeviceAppContainerAccess, mutate),
		ensureDeviceAppContainerAccess(L"\\\\.\\MountPointManager", mountManagerAppContainerAccess,
			mutate),
		ensureDirectoryAppContainerTraverse(drive + L"\\", mutate),
		usersExists ? ensureDirectoryAppContainerTraverse(users, mutate) : DeviceGrant::Present,
		{},
	};
	for (const auto& other : fixedNonSystemDrives()) {
		grants.driveRoots.emplace_back(other, ensureDirectoryAppContainerTraverse(other + L"\\", mutate));
	}
	return grants;
}

int reportHostGrants(const HostGrants& grants) {
	bool ok = grants.nul != DeviceGrant::Missing && grants.mountPointManager != DeviceGrant::Missing &&
		grants.systemDriveRoot != DeviceGrant::Missing && grants.usersRoot != DeviceGrant::Missing;
	for (const auto& root : grants.driveRoots) ok = ok && root.second != DeviceGrant::Missing;
	std::cout << "{\"ok\":" << (ok ? "true" : "false") << ",\"nul\":\"" << deviceGrantName(grants.nul)
		<< "\",\"mountPointManager\":\"" << deviceGrantName(grants.mountPointManager)
		<< "\",\"systemDriveRoot\":\"" << deviceGrantName(grants.systemDriveRoot)
		<< "\",\"usersRoot\":\"" << deviceGrantName(grants.usersRoot) << "\",\"driveRoots\":{";
	for (size_t index = 0; index < grants.driveRoots.size(); ++index) {
		const auto& root = grants.driveRoots[index];
		std::cout << (index ? "," : "") << "\"" << static_cast<char>(root.first[0]) << ":\":\""
			<< deviceGrantName(root.second) << "\"";
	}
	std::cout << "}}" << std::endl;
	return ok ? 0 : 3;
}

// ---------------------------------------------------------------------------------------------
// Persistent capability grants (#355, #356).
//
// Writable roots, read-only roots, config-file reads, ancestor traversal, and the Git control
// surface are stamped ONCE with ACEs for stable capability SIDs derived from fixed names
// (DeriveCapabilitySidsFromName). Every spawn's lowbox token carries the base capability plus
// one capability per writable root it is allowed, so a warm spawn reads DACLs, finds the stamp,
// and writes nothing: the SetNamedSecurityInfoW subtree walk happens on first use of a root
// only. Stamps are recorded in a ledger under %LOCALAPPDATA%\bound\lowbox and removed by
// `bound-lowbox revoke-grants`. No per-spawn ACL state exists, so a crashed helper leaves
// nothing to recover beyond the profile itself.
// ---------------------------------------------------------------------------------------------

// FILE_DELETE_CHILD lets the sandbox unlink hardlinked files (bun's install cache) whose own
// DACL never inherited DELETE from the workspace. Protected Git surfaces are pinned instead.
constexpr DWORD writableRootAccess =
	FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD;
constexpr DWORD readonlyRootAccess = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
// Traverse without listing: enough to open a known child by name. Used for ancestors of
// config files so %USERPROFILE% and %USERPROFILE%\.config are not listable through them.
constexpr DWORD traverseOnlyAccess = FILE_TRAVERSE | SYNCHRONIZE;
constexpr DWORD inheritAll = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;

unsigned aclWrites = 0;

struct Capability {
	std::wstring name;
	std::vector<unsigned char> storage;
	PSID sid = nullptr;
	std::wstring sidString;
};

using DeriveCapabilitySidsFromNameFn = BOOL(WINAPI*)(LPCWSTR, PSID**, DWORD*, PSID**, DWORD*);

bool deriveCapability(const std::wstring& name, Capability& out) {
	static DeriveCapabilitySidsFromNameFn derive = reinterpret_cast<DeriveCapabilitySidsFromNameFn>(
		GetProcAddress(GetModuleHandleW(L"kernelbase.dll"), "DeriveCapabilitySidsFromName"));
	if (!derive) {
		SetLastError(ERROR_PROC_NOT_FOUND);
		return false;
	}
	PSID* groups = nullptr;
	PSID* caps = nullptr;
	DWORD groupCount = 0, capCount = 0;
	if (!derive(name.c_str(), &groups, &groupCount, &caps, &capCount)) return false;
	bool ok = capCount > 0;
	if (ok) {
		const DWORD length = GetLengthSid(caps[0]);
		out.storage.resize(length);
		ok = CopySid(length, out.storage.data(), caps[0]) != FALSE;
		out.sid = out.storage.data();
	}
	for (DWORD i = 0; i < groupCount; ++i) LocalFree(groups[i]);
	for (DWORD i = 0; i < capCount; ++i) LocalFree(caps[i]);
	LocalFree(groups);
	LocalFree(caps);
	if (!ok) return false;
	LPWSTR text = nullptr;
	if (!ConvertSidToStringSidW(out.sid, &text)) return false;
	out.sidString = text;
	LocalFree(text);
	out.name = name;
	return true;
}

std::wstring lowerPath(std::wstring path) {
	while (path.size() > 3 && path.back() == L'\\') path.pop_back();
	for (auto& ch : path) ch = static_cast<wchar_t>(towlower(ch));
	return path;
}

std::wstring rootCapabilityName(const std::wstring& canonical) {
	unsigned long long hash = 1469598103934665603ULL;
	for (wchar_t ch : lowerPath(canonical)) {
		hash ^= static_cast<unsigned long long>(ch);
		hash *= 1099511628211ULL;
	}
	wchar_t text[17]{};
	swprintf_s(text, L"%016llx", hash);
	const std::wstring prefix = testNamespace.empty() ? L"bound.lowbox." : L"bound.lowbox." + testNamespace + L".";
	return prefix + L"root." + text;
}

std::wstring baseCapabilityName() {
	return testNamespace.empty() ? L"bound.lowbox.base" : L"bound.lowbox." + testNamespace + L".base";
}

std::wstring envValue(const wchar_t* name) {
	wchar_t buffer[32768]{};
	const DWORD length = GetEnvironmentVariableW(name, buffer, 32768);
	if (!length || length >= 32768) return {};
	return std::wstring(buffer, length);
}

std::wstring grantsLedgerPath() {
	std::wstring base = envValue(L"LOCALAPPDATA");
	if (base.empty()) return {};
	base += L"\\bound";
	CreateDirectoryW(base.c_str(), nullptr);
	base += L"\\lowbox";
	CreateDirectoryW(base.c_str(), nullptr);
	return base + (testNamespace.empty() ? L"\\grants.ledger" : L"\\grants-" + testNamespace + L".ledger");
}

bool appendLedger(const std::wstring& line) {
	const std::wstring path = grantsLedgerPath();
	if (path.empty()) return false;
	std::ofstream ledger(path, std::ios::app | std::ios::binary);
	ledger << utf8(line) << "\n";
	return ledger.good();
}

// Expands 8.3 short components (C:\PROGRA~1, C:\Users\USER~1) so a short alias cannot slip a
// broad container past the comparison below. A path that does not exist is returned unchanged.
std::wstring longPath(const std::wstring& path) {
	const DWORD needed = GetLongPathNameW(path.c_str(), nullptr, 0);
	if (!needed) return path;
	std::wstring out(needed, L'\0');
	const DWORD written = GetLongPathNameW(path.c_str(), out.data(), needed);
	if (!written || written >= needed) return path;
	out.resize(written);
	return out;
}

// Broad containers are never stamped: an inheritable grant there opens far more than a
// workspace, and the one-time propagation would walk the whole profile or volume. A path that
// is a listed container or any parent of one (%USERPROFILE%\AppData, C:\Users) is broad.
// %LOCALAPPDATA%\bound and everything beneath it is denied outright: the grants ledger lives
// there, and its PROTECT lines restore an arbitrary SDDL onto an arbitrary path at revoke time.
bool isBroadContainer(const std::wstring& canonical) {
	const std::wstring path = lowerPath(longPath(canonical));
	if (path.size() <= 3) return true;
	const auto coversListed = [&](const std::wstring& listed) {
		return listed == path || listed.rfind(path + L"\\", 0) == 0;
	};
	const wchar_t* names[] = {L"USERPROFILE", L"SystemRoot", L"ProgramFiles", L"ProgramFiles(x86)",
		L"ProgramData", L"LOCALAPPDATA", L"APPDATA", L"PUBLIC"};
	for (const auto* name : names) {
		const std::wstring value = envValue(name);
		if (!value.empty() && coversListed(lowerPath(longPath(fullPath(value))))) return true;
	}
	const std::wstring localAppData = envValue(L"LOCALAPPDATA");
	if (!localAppData.empty()) {
		const std::wstring ledgerRoot = lowerPath(longPath(fullPath(localAppData + L"\\bound")));
		if (path == ledgerRoot || path.rfind(ledgerRoot + L"\\", 0) == 0) return true;
	}
	return coversListed(lowerPath(longPath(systemDrive() + L"\\Users")));
}

bool isAppPackageSid(PSID sid) {
	const SID_IDENTIFIER_AUTHORITY* authority = GetSidIdentifierAuthority(sid);
	const SID_IDENTIFIER_AUTHORITY appPackage = SECURITY_APP_PACKAGE_AUTHORITY;
	return authority && memcmp(authority, &appPackage, sizeof(appPackage)) == 0;
}

bool hasExplicitAce(PACL dacl, PSID sid, DWORD mask, BYTE aceType, BYTE inheritFlags) {
	if (!dacl) return false;
	for (DWORD index = 0; index < dacl->AceCount; ++index) {
		void* raw = nullptr;
		if (!GetAce(dacl, index, &raw)) continue;
		const auto* header = static_cast<ACE_HEADER*>(raw);
		if (header->AceType != aceType || (header->AceFlags & INHERITED_ACE)) continue;
		if ((header->AceFlags & inheritAll) != inheritFlags) continue;
		const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
		if (EqualSid(reinterpret_cast<PSID>(const_cast<DWORD*>(&ace->SidStart)), sid) &&
			(ace->Mask & mask) == mask) return true;
	}
	return false;
}

// Re-applies (add) or strips (remove) the inherited copy of sid's ACE on every descendant of
// directory, one handle at a time through SetKernelObjectSecurity, which never walks on its own.
// A reparse point (junction, symlink, mount point) gets its OWN DACL updated in place: openForDacl
// opens it with FILE_FLAG_OPEN_REPARSE_POINT and SetKernelObjectSecurity writes that handle, so the
// target is never entered or modified. Traversing a junction needs access on the junction object
// itself, so skipping it would leave pre-existing workspace junctions unusable. The walk never
// recurses through a reparse point, and a protected DACL ends the walk below it, so a junction
// planted inside a writable root cannot carry a stamp or a revoke onto files outside it.
// Unwritable descendants are counted, not fatal.
void propagateInheritedAce(const std::wstring& directory, PSID sid, DWORD mask, bool add,
	unsigned& failures) {
	WIN32_FIND_DATAW entry{};
	HANDLE find = FindFirstFileExW((directory + L"\\*").c_str(), FindExInfoBasic, &entry,
		FindExSearchNameMatch, nullptr, FIND_FIRST_EX_LARGE_FETCH);
	if (find == INVALID_HANDLE_VALUE) {
		if (GetLastError() != ERROR_FILE_NOT_FOUND) ++failures;
		return;
	}
	do {
		const std::wstring name = entry.cFileName;
		if (name == L"." || name == L"..") continue;
		const std::wstring path = directory + L"\\" + name;
		Handle file;
		if (!openForDacl(path, READ_CONTROL | WRITE_DAC, file)) {
			++failures;
			continue;
		}
		// Re-check on the handle: the handle never follows a reparse point, so a junction swapped in
		// after enumeration only has its own DACL touched and is never recursed into.
		BY_HANDLE_FILE_INFORMATION info{};
		if (!GetFileInformationByHandle(file.value, &info)) {
			++failures;
			continue;
		}
		const bool isReparse = (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
		const bool isDirectory = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
		// Read the raw kernel descriptor. GetSecurityInfo synthesizes SE_DACL_PROTECTED for a child
		// whose DACL lacks SE_DACL_AUTO_INHERITED under a parent that has it, which would end the
		// walk at an ordinary directory; the kernel bit is set only on genuinely protected DACLs.
		DWORD needed = 0;
		GetKernelObjectSecurity(file.value, DACL_SECURITY_INFORMATION, nullptr, 0, &needed);
		if (needed == 0) {
			++failures;
			continue;
		}
		std::vector<BYTE> sdBuffer(needed);
		PSECURITY_DESCRIPTOR descriptor = sdBuffer.data();
		if (!GetKernelObjectSecurity(file.value, DACL_SECURITY_INFORMATION, descriptor, needed, &needed)) {
			++failures;
			continue;
		}
		SECURITY_DESCRIPTOR_CONTROL control{};
		DWORD revision{};
		BOOL present = FALSE;
		BOOL defaulted = FALSE;
		PACL dacl = nullptr;
		if (!GetSecurityDescriptorControl(descriptor, &control, &revision) ||
			!GetSecurityDescriptorDacl(descriptor, &present, &dacl, &defaulted)) {
			++failures;
			continue;
		}
		if (!present || !dacl) continue;
		// A protected DACL inherits nothing; its subtree inherits from it, so the walk stops there.
		const bool isProtected = (control & SE_DACL_PROTECTED) != 0;
		const DWORD capacity = dacl->AclSize + static_cast<DWORD>(sizeof(ACCESS_ALLOWED_ACE) + GetLengthSid(sid));
		std::vector<unsigned char> storage(capacity);
		PACL next = reinterpret_cast<PACL>(storage.data());
		bool ok = InitializeAcl(next, capacity, ACL_REVISION) != FALSE;
		bool changed = false;
		// Canonical order: explicit ACEs first, then inherited ones (the new ACE leads them).
		for (int pass = 0; ok && pass < 2; ++pass) {
			if (pass == 1 && add && !isProtected) {
				const BYTE flags = static_cast<BYTE>(INHERITED_ACE | (isDirectory ? inheritAll : 0));
				ok = AddAccessAllowedAceEx(next, ACL_REVISION, flags, mask, sid) != FALSE;
				changed = true;
			}
			for (DWORD index = 0; ok && index < dacl->AceCount; ++index) {
				void* raw = nullptr;
				if (!GetAce(dacl, index, &raw)) {
					ok = false;
					break;
				}
				const auto* header = static_cast<ACE_HEADER*>(raw);
				const bool inherited = (header->AceFlags & INHERITED_ACE) != 0;
				if (inherited != (pass == 1)) continue;
				if ((header->AceType == ACCESS_ALLOWED_ACE_TYPE || header->AceType == ACCESS_DENIED_ACE_TYPE) &&
					inherited &&
					EqualSid(reinterpret_cast<PSID>(&static_cast<ACCESS_ALLOWED_ACE*>(raw)->SidStart), sid)) {
					changed = true;
					continue;
				}
				ok = AddAce(next, ACL_REVISION, MAXDWORD, raw, header->AceSize) != FALSE;
			}
		}
		// An unprotected descendant inherits from its auto-inherit parent, so its DACL keeps
		// SE_DACL_AUTO_INHERITED on revoke as on stamp; dropping it would turn D:AI into D:.
		if (!isProtected) control |= SE_DACL_AUTO_INHERITED;
		if (!ok || (changed && !writeDaclInPlace(file.value, next, control))) {
			++failures;
			continue;
		}
		if (isDirectory && !isProtected && !isReparse) propagateInheritedAce(path, sid, mask, add, failures);
	} while (FindNextFileW(find, &entry));
	FindClose(find);
}

// True when any descendant of directory is a reparse point. Enumeration never enters one.
bool subtreeHasReparsePoint(const std::wstring& directory) {
	WIN32_FIND_DATAW entry{};
	HANDLE find = FindFirstFileExW((directory + L"\\*").c_str(), FindExInfoBasic, &entry,
		FindExSearchNameMatch, nullptr, FIND_FIRST_EX_LARGE_FETCH);
	if (find == INVALID_HANDLE_VALUE) return false;
	bool found = false;
	do {
		const std::wstring name = entry.cFileName;
		if (name == L"." || name == L"..") continue;
		if (entry.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) found = true;
		else if (entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) found = subtreeHasReparsePoint(directory + L"\\" + name);
	} while (!found && FindNextFileW(find, &entry));
	FindClose(find);
	return found;
}

// Writes an inheritable root DACL. SetNamedSecurityInfoW propagation follows junctions inside the
// subtree (oracle: "first stamp does not propagate through a junction"), so a subtree holding any
// reparse point is written by handle and walked by propagateInheritedAce, which updates a reparse
// point's own DACL but never enters it.
bool writeInheritableRoot(const std::wstring& path, HANDLE file, PACL next,
	SECURITY_DESCRIPTOR_CONTROL control, PSID sid, DWORD mask, bool add) {
	if (!subtreeHasReparsePoint(path)) {
		const DWORD status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
			DACL_SECURITY_INFORMATION, nullptr, nullptr, next, nullptr);
		SetLastError(status);
		return status == ERROR_SUCCESS;
	}
	if (!writeDaclInPlace(file, next, control | SE_DACL_AUTO_INHERITED)) return false;
	unsigned skipped = 0;
	propagateInheritedAce(path, sid, mask, add, skipped);
	return true;
}

// Adds one explicit ACE for cap on path unless an identical stamp is already present; an\n// inheritable stamp goes through writeInheritableRoot. Returns false with GetLastError set.
bool stampAce(const std::wstring& path, const Capability& cap, DWORD mask, DWORD inheritance,
	ACCESS_MODE mode = GRANT_ACCESS) {
	Handle file;
	if (!openForDacl(path, READ_CONTROL, file)) return false;
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	DWORD status = GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
		&dacl, nullptr, &descriptor);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	const BYTE aceType = mode == DENY_ACCESS ? ACCESS_DENIED_ACE_TYPE : ACCESS_ALLOWED_ACE_TYPE;
	const BYTE flags = inheritance == NO_INHERITANCE ? 0 : static_cast<BYTE>(inheritAll);
	if (hasExplicitAce(dacl, cap.sid, mask, aceType, flags)) return true;
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
	EXPLICIT_ACCESS_W access{};
	access.grfAccessPermissions = mask;
	access.grfAccessMode = mode;
	access.grfInheritance = inheritance;
	access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
	access.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
	access.Trustee.ptstrName = static_cast<LPWSTR>(cap.sid);
	PACL next = nullptr;
	status = SetEntriesInAclW(1, &access, dacl, &next);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	std::unique_ptr<void, decltype(&LocalFree)> nextGuard(next, &LocalFree);
	// Open WRITE_DAC before recording the grant: a path the caller cannot rewrite (system or
	// non-user-owned ancestors, read-only roots) must fail without leaving a phantom ledger line.
	// The ledger is still written before the DACL mutates, so a crash leaves a revocable record.
	Handle writable;
	if (!openForDacl(path, READ_CONTROL | WRITE_DAC, writable)) return false;
	if (!appendLedger(std::wstring(mode == DENY_ACCESS ? L"DENY\t" : L"ACE\t") + cap.sidString + L"\t" +
		(flags ? L"1" : L"0") + L"\t" + path)) {
		SetLastError(ERROR_WRITE_FAULT);
		return false;
	}
	++aclWrites;
	if (flags) return writeInheritableRoot(path, writable, next, control, cap.sid, mask, true);
	return writeDaclInPlace(writable, next, control);
}

// Grants cap `mask` on every ancestor of path (non-inheritable). Ancestors already open to ALL
// APPLICATION PACKAGES (setup-host's drive roots and C:\Users) are skipped; failures become
// missingGrants entries instead of failing the spawn.
void stampAncestors(const std::wstring& rawPath, const Capability& cap, DWORD mask,
	PSID allApplicationPackages) {
	std::wstring path = fullPath(rawPath);
	while (path.size() > 3 && path.back() == L'\\') path.pop_back();
	for (size_t slash = path.find_last_of(L'\\'); slash != std::wstring::npos && slash >= 2;
		slash = path.find_last_of(L'\\', slash - 1)) {
		const std::wstring ancestor = path.substr(0, slash == 2 ? 3 : slash);
		if (!isReparsePoint(ancestor)) {
			Handle file;
			PACL dacl = nullptr;
			PSECURITY_DESCRIPTOR descriptor = nullptr;
			bool open = false;
			if (openForDacl(ancestor, READ_CONTROL, file) &&
				GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl,
					nullptr, &descriptor) == ERROR_SUCCESS) {
				open = daclGrantsSid(dacl, allApplicationPackages, mask) || daclGrantsSid(dacl, cap.sid, mask);
			}
			if (descriptor) LocalFree(descriptor);
			if (!open && !stampAce(ancestor, cap, mask, NO_INHERITANCE)) {
				missingGrants.push_back(L"ancestor:" + ancestor);
			}
		}
		if (slash == 2) break;
	}
}

// --- User-level Git config path targets (#360) -------------------------------------------
// Git reads files named by path-valued keys in the user config before it touches the
// workspace; an unreadable one prints "warning: unable to access ...: Permission denied".
// A small bounded INI reader extracts those keys without spawning git.

std::wstring lowerAscii(std::wstring value) {
	for (auto& ch : value) ch = static_cast<wchar_t>(towlower(ch));
	return value;
}

std::wstring trimWs(const std::wstring& value) {
	size_t begin = 0, end = value.size();
	while (begin < end && iswspace(value[begin])) ++begin;
	while (end > begin && iswspace(value[end - 1])) --end;
	return value.substr(begin, end - begin);
}

// Parses a git-config value: strips inline comments outside quotes, removes quotes, and
// unescapes \\ \" \t \n inside or outside quotes.
std::wstring parseGitConfigValue(const std::wstring& raw) {
	std::wstring out;
	bool quoted = false;
	size_t lastNonSpace = 0;
	const std::wstring value = trimWs(raw);
	for (size_t i = 0; i < value.size(); ++i) {
		const wchar_t ch = value[i];
		if (ch == L'"') { quoted = !quoted; lastNonSpace = out.size(); continue; }
		if (!quoted && (ch == L'#' || ch == L';')) break;
		if (ch == L'\\' && i + 1 < value.size()) {
			const wchar_t next = value[++i];
			if (next == L'\\' || next == L'"') out.push_back(next);
			else if (next == L't') out.push_back(L'\t');
			else if (next == L'n') out.push_back(L'\n');
			else { out.push_back(L'\\'); out.push_back(next); }
			lastNonSpace = out.size();
			continue;
		}
		out.push_back(ch);
		if (quoted || !iswspace(ch)) lastNonSpace = out.size();
	}
	out.resize(lastNonSpace);
	return out;
}

struct GitConfigEntry {
	std::wstring section;     // lower-case section name
	std::wstring subsection;  // optional subsection (unquoted, case preserved)
	std::wstring name;        // lower-case key name
	std::wstring value;
};

std::vector<GitConfigEntry> parseGitConfigText(const std::wstring& text) {
	std::vector<GitConfigEntry> out;
	std::wstring section;
	std::wstring subsection;
	size_t pos = 0;
	while (pos < text.size()) {
		size_t eol = text.find(L'\n', pos);
		if (eol == std::wstring::npos) eol = text.size();
		std::wstring line = trimWs(text.substr(pos, eol - pos));
		pos = eol + 1;
		if (line.empty() || line[0] == L'#' || line[0] == L';') continue;
		if (line[0] == L'[') {
			const size_t close = line.find(L']');
			if (close == std::wstring::npos) { section.clear(); subsection.clear(); continue; }
			const std::wstring header = trimWs(line.substr(1, close - 1));
			subsection.clear();
			const size_t space = header.find_first_of(L" \t\"");
			if (space != std::wstring::npos) {
				section = lowerAscii(header.substr(0, space));
				const size_t q1 = header.find(L'"', space);
				const size_t q2 = q1 != std::wstring::npos ? header.rfind(L'"') : std::wstring::npos;
				if (q1 != std::wstring::npos && q2 != std::wstring::npos && q2 > q1) {
					subsection = header.substr(q1 + 1, q2 - q1 - 1);
				}
			} else {
				const size_t dot = header.find(L'.');
				if (dot != std::wstring::npos) {
					section = lowerAscii(header.substr(0, dot));
					subsection = header.substr(dot + 1);
				} else {
					section = lowerAscii(header);
				}
			}
			line = trimWs(line.substr(close + 1));
			if (line.empty() || line[0] == L'#' || line[0] == L';') continue;
		}
		if (section.empty()) continue;
		const size_t eq = line.find(L'=');
		const std::wstring name = lowerAscii(trimWs(eq == std::wstring::npos ? line : line.substr(0, eq)));
		if (name.empty() || eq == std::wstring::npos) continue;
		out.push_back({section, subsection, name, parseGitConfigValue(line.substr(eq + 1))});
	}
	return out;
}

bool readSmallTextFile(const std::wstring& path, std::wstring& text) {
	Handle file;
	file.reset(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
		OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
	if (file.value == INVALID_HANDLE_VALUE) return false;
	LARGE_INTEGER size{};
	if (!GetFileSizeEx(file.value, &size) || size.QuadPart > 1024 * 1024) return false;
	std::string bytes(static_cast<size_t>(size.QuadPart), '\0');
	DWORD read = 0;
	if (!bytes.empty() && !ReadFile(file.value, bytes.data(), static_cast<DWORD>(bytes.size()), &read, nullptr)) {
		return false;
	}
	bytes.resize(read);
	if (bytes.size() >= 3 && bytes.compare(0, 3, "\xEF\xBB\xBF") == 0) bytes.erase(0, 3);
	const int wide = MultiByteToWideChar(CP_UTF8, 0, bytes.data(), static_cast<int>(bytes.size()), nullptr, 0);
	text.assign(static_cast<size_t>(wide), L'\0');
	if (wide > 0) {
		MultiByteToWideChar(CP_UTF8, 0, bytes.data(), static_cast<int>(bytes.size()), text.data(), wide);
	}
	return true;
}

bool isAbsoluteWinPath(const std::wstring& path) {
	return (path.size() >= 3 && iswalpha(path[0]) && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/')) ||
		(path.size() >= 2 && (path[0] == L'\\' || path[0] == L'/') && (path[1] == L'\\' || path[1] == L'/'));
}

// Expands ~/ and ~\ against profileDir, resolves relative paths against base, normalises
// separators. Returns empty when the value cannot be resolved.
std::wstring resolveGitConfigPath(std::wstring value, const std::wstring& profileDir, const std::wstring& base) {
	if (value.empty()) return L"";
	for (auto& ch : value) if (ch == L'/') ch = L'\\';
	if (value == L"~" ) return L"";
	if (value.size() >= 2 && value[0] == L'~' && value[1] == L'\\') {
		if (profileDir.empty()) return L"";
		return profileDir + value.substr(1);
	}
	if (value[0] == L'~') return L"";  // ~user is not supported
	if (isAbsoluteWinPath(value)) return value;
	if (value[0] == L'\\') return L"";  // drive-relative root; ambiguous
	if (base.empty()) return L"";
	return base + L"\\" + value;
}

std::wstring parentDir(const std::wstring& path) {
	const size_t slash = path.find_last_of(L"\\/");
	return slash == std::wstring::npos ? L"" : path.substr(0, slash);
}

void collectGitConfigTargets(const std::wstring& configPath, const std::wstring& profileDir, int depth,
	std::vector<std::wstring>& visited, std::vector<std::wstring>& out) {
	if (depth > 5 || configPath.empty()) return;
	const std::wstring key = lowerAscii(fullPath(configPath));
	if (key.empty()) return;
	if (std::find(visited.begin(), visited.end(), key) != visited.end()) return;
	visited.push_back(key);
	std::wstring text;
	if (!readSmallTextFile(configPath, text)) return;
	for (const auto& entry : parseGitConfigText(text)) {
		// [include] path and [includeIf "<cond>"] path: conditions are not evaluated, so every
		// conditional include target gets a read grant (harmless if git skips it).
		if ((entry.section == L"include" || entry.section == L"includeif") && entry.name == L"path") {
			const std::wstring target = resolveGitConfigPath(entry.value, profileDir, parentDir(configPath));
			if (target.empty()) continue;
			out.push_back(target);
			collectGitConfigTargets(target, profileDir, depth + 1, visited, out);
		} else if (
			(entry.section == L"core" && entry.subsection.empty() &&
				(entry.name == L"excludesfile" || entry.name == L"attributesfile")) ||
			(entry.section == L"commit" && entry.subsection.empty() && entry.name == L"template") ||
			(entry.section == L"blame" && entry.subsection.empty() && entry.name == L"ignorerevsfile") ||
			(entry.section == L"gpg" && lowerAscii(entry.subsection) == L"ssh" &&
				entry.name == L"allowedsignersfile")) {
			const std::wstring target = resolveGitConfigPath(entry.value, profileDir, profileDir);
			if (!target.empty()) out.push_back(target);
		}
	}
}

// True when any component of the normalised path is ".git" - workspace control surfaces keep
// their own protected DACLs and must never receive a user-config grant.
bool pathHasGitSegment(const std::wstring& path) {
	size_t start = 0;
	while (start <= path.size()) {
		size_t end = path.find_first_of(L"\\/", start);
		if (end == std::wstring::npos) end = path.size();
		if (lowerAscii(path.substr(start, end - start)) == L".git") return true;
		start = end + 1;
	}
	return false;
}

// User-level CLI configuration that tools read before touching the workspace. Git for Windows
// aborts with exit 128 on an existing but unreadable global config (#356); gh, bun and npm
// likewise read these on start. Only files that exist are granted, read-only, non-inheritable.
// GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME and GH_CONFIG_DIR are honoured.
std::vector<std::wstring> userConfigCandidates() {
	std::vector<std::wstring> out;
	const std::wstring profileDir = envValue(L"USERPROFILE");
	const std::wstring xdg = envValue(L"XDG_CONFIG_HOME");
	const std::wstring configHome = !xdg.empty() ? xdg : (profileDir.empty() ? L"" : profileDir + L"\\.config");
	const std::wstring gitGlobal = envValue(L"GIT_CONFIG_GLOBAL");
	if (!gitGlobal.empty()) out.push_back(gitGlobal);
	else if (!profileDir.empty()) out.push_back(profileDir + L"\\.gitconfig");
	if (!configHome.empty()) {
		for (const wchar_t* leaf : {L"config", L"ignore", L"attributes"}) {
			out.push_back(configHome + L"\\git\\" + leaf);
		}
		out.push_back(configHome + L"\\.bunfig.toml");
	}
	if (!profileDir.empty()) {
		out.push_back(profileDir + L"\\.gitignore");
		out.push_back(profileDir + L"\\.gitattributes");
	}
	{
		std::vector<std::wstring> visited, targets;
		const std::wstring globalConfig = !gitGlobal.empty() ? gitGlobal
			: (profileDir.empty() ? L"" : profileDir + L"\\.gitconfig");
		collectGitConfigTargets(globalConfig, profileDir, 0, visited, targets);
		if (!configHome.empty()) collectGitConfigTargets(configHome + L"\\git\\config", profileDir, 0, visited, targets);
		out.insert(out.end(), targets.begin(), targets.end());
	}
	const std::wstring ghDir = envValue(L"GH_CONFIG_DIR");
	const std::wstring appData = envValue(L"APPDATA");
	const std::wstring ghBase = !ghDir.empty() ? ghDir : (appData.empty() ? L"" : appData + L"\\GitHub CLI");
	if (!ghBase.empty()) {
		out.push_back(ghBase + L"\\config.yml");
		out.push_back(ghBase + L"\\hosts.yml");
	}
	if (!profileDir.empty()) {
		out.push_back(profileDir + L"\\.bunfig.toml");
		out.push_back(profileDir + L"\\.npmrc");
	}
	return out;
}

bool pathOverlaps(const std::wstring& a, const std::wstring& b) {
	const std::wstring la = lowerPath(a), lb = lowerPath(b);
	return la == lb || la.rfind(lb + L"\\", 0) == 0 || lb.rfind(la + L"\\", 0) == 0;
}

void grantUserConfigReads(const Capability& base, PSID allApplicationPackages,
	const std::vector<std::wstring>& denyRead = {}) {
	for (const auto& raw : userConfigCandidates()) {
		const std::wstring path = fullPath(raw);
		if (path.empty() || pathHasGitSegment(path)) continue;
		bool denied = false;
		for (const auto& deny : denyRead) {
			if (!deny.empty() && pathOverlaps(path, fullPath(deny))) denied = true;
		}
		if (denied) continue;
		const DWORD attributes = GetFileAttributesW(path.c_str());
		if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_DIRECTORY)) continue;
		if (containsReparsePoint(path)) {
			missingGrants.push_back(L"config:" + path);
			continue;
		}
		stampAncestors(path, base, traverseOnlyAccess, allApplicationPackages);
		if (!stampAce(path, base, FILE_GENERIC_READ, NO_INHERITANCE)) {
			missingGrants.push_back(L"config:" + path);
		}
	}
}

// Persistent protection for one Git control surface (.git/config, .git/hooks, ...). The DACL is
// made protected: inherited ACEs are copied explicitly except app-package/capability ACEs that
// carry write rights, and the base capability gets read/execute (inheritable on directories).
// The original DACL is saved to the ledger so revoke-grants restores it. A surface that already
// carries this shape is left untouched.
bool protectGitSurfacePersistent(const std::wstring& rawPath, const Capability& base) {
	const std::wstring path = fullPath(rawPath);
	const DWORD attributes = GetFileAttributesW(path.c_str());
	if (attributes == INVALID_FILE_ATTRIBUTES) return true;
	if (path.empty() || containsReparsePoint(path)) {
		SetLastError(ERROR_ACCESS_DENIED);
		return false;
	}
	const bool directory = (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	DWORD status = GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
		nullptr, nullptr, &dacl, nullptr, &descriptor);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
	const BYTE readFlags = directory ? static_cast<BYTE>(inheritAll) : 0;
	bool writableByPackage = false;
	for (DWORD index = 0; dacl && index < dacl->AceCount; ++index) {
		void* raw = nullptr;
		if (!GetAce(dacl, index, &raw)) return false;
		const auto* header = static_cast<ACE_HEADER*>(raw);
		if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
		const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
		if (isAppPackageSid(reinterpret_cast<PSID>(const_cast<DWORD*>(&ace->SidStart))) &&
			(ace->Mask & protectedGitWriteMask) != 0) writableByPackage = true;
	}
	if ((control & SE_DACL_PROTECTED) && !writableByPackage &&
		hasExplicitAce(dacl, base.sid, readonlyRootAccess, ACCESS_ALLOWED_ACE_TYPE, readFlags)) {
		return true;
	}
	if (directory) {
		// Validates the hooks tree (no reparse points) only when the DACL is about to change.
		std::vector<std::pair<std::wstring, bool>> descendants;
		if (!collectExistingHookDescendants(path, descendants)) return false;
	}
	LPWSTR sddl = nullptr;
	if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION_1,
		DACL_SECURITY_INFORMATION, &sddl, nullptr)) return false;
	const std::wstring original = sddl;
	LocalFree(sddl);
	const DWORD capacity = (dacl ? dacl->AclSize : sizeof(ACL)) +
		static_cast<DWORD>(sizeof(ACCESS_ALLOWED_ACE) + GetLengthSid(base.sid));
	std::vector<unsigned char> storage(capacity);
	PACL filtered = reinterpret_cast<PACL>(storage.data());
	if (!InitializeAcl(filtered, capacity, ACL_REVISION)) return false;
	for (DWORD index = 0; dacl && index < dacl->AceCount; ++index) {
		void* raw = nullptr;
		if (!GetAce(dacl, index, &raw)) return false;
		auto* header = static_cast<ACE_HEADER*>(raw);
		if (header->AceType == ACCESS_ALLOWED_ACE_TYPE) {
			const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
			if (isAppPackageSid(reinterpret_cast<PSID>(const_cast<DWORD*>(&ace->SidStart))) &&
				(ace->Mask & protectedGitWriteMask) != 0) continue;
		}
		std::vector<unsigned char> copy(static_cast<const unsigned char*>(raw),
			static_cast<const unsigned char*>(raw) + header->AceSize);
		reinterpret_cast<ACE_HEADER*>(copy.data())->AceFlags &= static_cast<BYTE>(~INHERITED_ACE);
		if (!AddAce(filtered, ACL_REVISION, MAXDWORD, copy.data(), header->AceSize)) return false;
	}
	if (!AddAccessAllowedAceEx(filtered, ACL_REVISION, readFlags, readonlyRootAccess, base.sid)) return false;
	{
		Handle writable;
		if (!openForDacl(path, READ_CONTROL | WRITE_DAC, writable)) return false;
	}
	if (!appendLedger(L"PROTECT\t" + original + L"\t" + path)) {
		SetLastError(ERROR_WRITE_FAULT);
		return false;
	}
	++aclWrites;
	// Directories propagate so existing hooks re-inherit the read-only shape; the walk covers
	// only the (small) hooks tree, once.
	status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, filtered,
		nullptr);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	return true;
}

// True when dacl carries an ALLOW ACE naming an app-package/capability SID that will survive
// protecting an ancestor: any explicit ACE, or any ACE on a protected DACL (where inherited-flagged
// entries are frozen and not recomputed by parent propagation).
bool hasExplicitPackageAllow(PACL dacl, bool protectedDacl) {
	for (DWORD index = 0; dacl && index < dacl->AceCount; ++index) {
		void* raw = nullptr;
		if (!GetAce(dacl, index, &raw)) return true;
		const auto* header = static_cast<ACE_HEADER*>(raw);
		if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
		if (!protectedDacl && (header->AceFlags & INHERITED_ACE)) continue;
		const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
		if (isAppPackageSid(reinterpret_cast<PSID>(const_cast<DWORD*>(&ace->SidStart)))) return true;
	}
	return false;
}

// Collects every descendant of directory (never entering reparse points) whose DACL holds an
// explicit app-package/capability ALLOW ACE. Protecting the denied root only replaces inherited
// ACEs below it; explicit ones survive and AppContainer tokens keep traverse-bypass, so such a
// child stays openable by full path unless it is stripped too.
bool collectPackageAllowedDescendants(const std::wstring& directory, std::vector<std::wstring>& out) {
	WIN32_FIND_DATAW entry{};
	HANDLE find = FindFirstFileExW((directory + L"\\*").c_str(), FindExInfoBasic, &entry,
		FindExSearchNameMatch, nullptr, FIND_FIRST_EX_LARGE_FETCH);
	if (find == INVALID_HANDLE_VALUE) return true;
	bool ok = true;
	do {
		const std::wstring name = entry.cFileName;
		if (name == L"." || name == L"..") continue;
		if (entry.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
			ok = false;
			SetLastError(ERROR_ACCESS_DENIED);
			break;
		}
		const std::wstring child = directory + L"\\" + name;
		PACL dacl = nullptr;
		PSECURITY_DESCRIPTOR descriptor = nullptr;
		const DWORD status = GetNamedSecurityInfoW(child.c_str(), SE_FILE_OBJECT,
			DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl, nullptr, &descriptor);
		if (status != ERROR_SUCCESS) {
			SetLastError(status);
			ok = false;
			break;
		}
		SECURITY_DESCRIPTOR_CONTROL control{};
		DWORD revision{};
		const bool flagged = !GetSecurityDescriptorControl(descriptor, &control, &revision) ||
			hasExplicitPackageAllow(dacl, (control & SE_DACL_PROTECTED) != 0);
		LocalFree(descriptor);
		if (flagged) out.push_back(child);
		if (entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ok = collectPackageAllowedDescendants(child, out);
	} while (ok && FindNextFileW(find, &entry));
	FindClose(find);
	return ok;
}

// Removes every explicit app-package/capability ALLOW ACE from one descendant, keeping its
// protection bit. The original DACL goes to the ledger first so revoke-grants restores it.
bool stripDescendantPackageAllows(const std::wstring& path) {
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	DWORD status = GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
		nullptr, nullptr, &dacl, nullptr, &descriptor);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
	const bool isProtected = (control & SE_DACL_PROTECTED) != 0;
	LPWSTR sddl = nullptr;
	if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION_1,
		DACL_SECURITY_INFORMATION, &sddl, nullptr)) return false;
	const std::wstring original = sddl;
	LocalFree(sddl);
	const DWORD capacity = dacl ? dacl->AclSize : static_cast<DWORD>(sizeof(ACL));
	std::vector<unsigned char> storage(capacity);
	PACL filtered = reinterpret_cast<PACL>(storage.data());
	if (!InitializeAcl(filtered, capacity, ACL_REVISION)) return false;
	for (DWORD index = 0; dacl && index < dacl->AceCount; ++index) {
		void* raw = nullptr;
		if (!GetAce(dacl, index, &raw)) return false;
		const auto* header = static_cast<ACE_HEADER*>(raw);
		// Unprotected objects get inherited ACEs recomputed from the parent on write.
		if (!isProtected && (header->AceFlags & INHERITED_ACE)) continue;
		if (header->AceType == ACCESS_ALLOWED_ACE_TYPE) {
			const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(raw);
			if (isAppPackageSid(reinterpret_cast<PSID>(const_cast<DWORD*>(&ace->SidStart)))) continue;
		}
		if (!AddAce(filtered, ACL_REVISION, MAXDWORD, raw, header->AceSize)) return false;
	}
	if (!appendLedger(L"PROTECT\t" + original + L"\t" + path)) {
		SetLastError(ERROR_WRITE_FAULT);
		return false;
	}
	++aclWrites;
	status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION |
			(isProtected ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION),
		nullptr, nullptr, filtered, nullptr);
	SetLastError(status);
	return status == ERROR_SUCCESS;
}

// Persistent read denial for one --deny-read target (#489). The AppContainer access check ignores
// ACCESS_DENIED_ACE entries naming S-1-15-* SIDs, so a DENY ACE cannot work. Instead the DACL is
// made protected with every app-package/capability ACE stripped: the lowbox token then has no ALLOW
// path to the object regardless of writable/readonly grants on ancestors. The original DACL is
// saved to the ledger as a PROTECT line so revoke-grants restores it exactly. A target already in
// that shape is left untouched (O(1) warm path).
bool protectDenyReadPersistent(const std::wstring& rawPath) {
	std::wstring path = fullPath(rawPath);
	while (path.size() > 3 && path.back() == L'\\') path.pop_back();
	const DWORD attributes = GetFileAttributesW(path.c_str());
	if (attributes == INVALID_FILE_ATTRIBUTES) return true;
	if (path.empty() || containsReparsePoint(path)) {
		SetLastError(ERROR_ACCESS_DENIED);
		return false;
	}
	const bool directory = (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	DWORD status = GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
		nullptr, nullptr, &dacl, nullptr, &descriptor);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
	bool packageAllowed = false;
	for (DWORD index = 0; dacl && index < dacl->AceCount; ++index) {
		void* raw = nullptr;
		if (!GetAce(dacl, index, &raw)) return false;
		const auto* header = static_cast<ACE_HEADER*>(raw);
		if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
		const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
		if (isAppPackageSid(reinterpret_cast<PSID>(const_cast<DWORD*>(&ace->SidStart)))) packageAllowed = true;
	}
	// SetNamedSecurityInfoW propagation follows junctions inside the subtree, so a denied directory
	// holding any reparse point fails closed instead of carrying the rewrite outside it.
	if (directory && subtreeHasReparsePoint(path)) {
		SetLastError(ERROR_ACCESS_DENIED);
		return false;
	}
	std::vector<std::wstring> flaggedDescendants;
	if (directory && !collectPackageAllowedDescendants(path, flaggedDescendants)) return false;
	const bool rootDone = (control & SE_DACL_PROTECTED) && !packageAllowed;
	if (rootDone) {
		for (const auto& child : flaggedDescendants) {
			if (!stripDescendantPackageAllows(child)) return false;
		}
		return true;
	}
	LPWSTR sddl = nullptr;
	if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION_1,
		DACL_SECURITY_INFORMATION, &sddl, nullptr)) return false;
	const std::wstring original = sddl;
	LocalFree(sddl);
	const DWORD capacity = dacl ? dacl->AclSize : static_cast<DWORD>(sizeof(ACL));
	std::vector<unsigned char> storage(capacity);
	PACL filtered = reinterpret_cast<PACL>(storage.data());
	if (!InitializeAcl(filtered, capacity, ACL_REVISION)) return false;
	for (DWORD index = 0; dacl && index < dacl->AceCount; ++index) {
		void* raw = nullptr;
		if (!GetAce(dacl, index, &raw)) return false;
		auto* header = static_cast<ACE_HEADER*>(raw);
		if (header->AceType == ACCESS_ALLOWED_ACE_TYPE) {
			const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
			if (isAppPackageSid(reinterpret_cast<PSID>(const_cast<DWORD*>(&ace->SidStart)))) continue;
		}
		std::vector<unsigned char> copy(static_cast<const unsigned char*>(raw),
			static_cast<const unsigned char*>(raw) + header->AceSize);
		reinterpret_cast<ACE_HEADER*>(copy.data())->AceFlags &= static_cast<BYTE>(~INHERITED_ACE);
		if (!AddAce(filtered, ACL_REVISION, MAXDWORD, copy.data(), header->AceSize)) return false;
	}
	{
		Handle writable;
		if (!openForDacl(path, READ_CONTROL | WRITE_DAC, writable)) return false;
	}
	if (!appendLedger(L"PROTECT\t" + original + L"\t" + path)) {
		SetLastError(ERROR_WRITE_FAULT);
		return false;
	}
	++aclWrites;
	status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, filtered,
		nullptr);
	if (status != ERROR_SUCCESS) {
		SetLastError(status);
		return false;
	}
	// Root first: its propagation recomputes inherited ACEs below, so the descendants' ledgered
	// originals are their post-root shape and reverse-order revoke restores the root last.
	for (const auto& child : flaggedDescendants) {
		if (!stripDescendantPackageAllows(child)) return false;
	}
	return true;
}

// Denies the sandbox DELETE/WRITE_DAC/WRITE_OWNER on the directory holding a protected surface
// (.git, a worktree gitdir). This alone does not stop `ren .git x`: a parent granting
// FILE_DELETE_CHILD still permits the rename. The watcher's pin handles (no FILE_SHARE_DELETE,
// on every component from the surface up to the volume root) are what block renames and deletes;
// the deny ACE keeps the sandbox from rewriting the container's own DACL to undo protection.
bool denyContainerDelete(const std::wstring& rawPath, const Capability& base) {
	const std::wstring path = fullPath(rawPath);
	if (path.empty() || GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) return true;
	if (containsReparsePoint(path)) {
		SetLastError(ERROR_ACCESS_DENIED);
		return false;
	}
	return stampAce(path, base, DELETE | WRITE_DAC | WRITE_OWNER, NO_INHERITANCE, DENY_ACCESS);
}

// Removes every ledger grant: ACE/DENY lines drop the explicit capability ACE (re-propagating
// when it was inheritable); PROTECT lines restore the saved DACL. Lines are processed newest
// first so a later PROTECT restore happens before the older ACE removal above it. An ACE/DENY
// line whose path is gone, or whose object carries no explicit ACE for the SID (a duplicate
// already revoked, or a stale entry on a path the stamp never wrote), counts as revoked without
// opening WRITE_DAC. Failed lines are kept in the ledger in original order; the rest are dropped.
struct MutexLock {
	HANDLE value = nullptr;
	~MutexLock() {
		if (value) {
			ReleaseMutex(value);
			CloseHandle(value);
		}
	}
};

bool lockGrants(MutexLock& lock) {
	lock.value = CreateMutexW(nullptr, FALSE, L"Local\\bound-lowbox-grants");
	if (!lock.value) return false;
	const DWORD wait = WaitForSingleObject(lock.value, INFINITE);
	return wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED;
}

bool isExplicitSidAce(void* raw, PSID sid) {
	const auto* header = static_cast<ACE_HEADER*>(raw);
	return (header->AceType == ACCESS_ALLOWED_ACE_TYPE || header->AceType == ACCESS_DENIED_ACE_TYPE) &&
		(header->AceFlags & INHERITED_ACE) == 0 &&
		EqualSid(reinterpret_cast<PSID>(&static_cast<ACCESS_ALLOWED_ACE*>(raw)->SidStart), sid);
}

// Revokes one ACE/DENY ledger entry. A missing path, or an object with no explicit ACE for the
// SID, is already revoked: READ_CONTROL alone decides that, so unwritable paths never fail here.
bool revokeLedgerAce(const std::wstring& path, const std::wstring& sidString, bool inheritable) {
	if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) return true;
	PSID sid = nullptr;
	if (!ConvertStringSidToSidW(sidString.c_str(), &sid)) return false;
	std::unique_ptr<void, decltype(&LocalFree)> sidGuard(sid, &LocalFree);
	{
		Handle readHandle;
		if (!openForDacl(path, READ_CONTROL, readHandle)) return false;
		PACL dacl = nullptr;
		PSECURITY_DESCRIPTOR descriptor = nullptr;
		if (GetSecurityInfo(readHandle.value, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr,
			nullptr, &dacl, nullptr, &descriptor) != ERROR_SUCCESS) {
			if (descriptor) LocalFree(descriptor);
			return false;
		}
		std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
		bool present = false;
		for (DWORD index = 0; dacl && !present && index < dacl->AceCount; ++index) {
			void* raw = nullptr;
			if (!GetAce(dacl, index, &raw)) return false;
			present = isExplicitSidAce(raw, sid);
		}
		if (!present) return true;
	}
	Handle file;
	if (!openForDacl(path, READ_CONTROL | WRITE_DAC, file)) return false;
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	if (GetSecurityInfo(file.value, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
		&dacl, nullptr, &descriptor) != ERROR_SUCCESS || !dacl) {
		if (descriptor) LocalFree(descriptor);
		return false;
	}
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
	std::vector<unsigned char> storage(dacl->AclSize);
	PACL next = reinterpret_cast<PACL>(storage.data());
	if (!InitializeAcl(next, dacl->AclSize, ACL_REVISION)) return false;
	for (DWORD index = 0; index < dacl->AceCount; ++index) {
		void* raw = nullptr;
		if (!GetAce(dacl, index, &raw)) return false;
		if (isExplicitSidAce(raw, sid)) continue;
		if (!AddAce(next, ACL_REVISION, MAXDWORD, raw, static_cast<ACE_HEADER*>(raw)->AceSize)) return false;
	}
	return inheritable ? writeInheritableRoot(path, file.value, next, control, sid, 0, false)
		: writeDaclInPlace(file.value, next, control);
}

int revokeGrants() {
	MutexLock lock;
	if (!lockGrants(lock)) {
		std::cout << "{\"ok\":false,\"entries\":0,\"failures\":1}" << std::endl;
		return 3;
	}
	const std::wstring ledgerPath = grantsLedgerPath();
	std::ifstream ledger(ledgerPath, std::ios::binary);
	std::vector<std::wstring> lines;
	std::vector<std::string> rawLines;
	for (std::string line; std::getline(ledger, line);) {
		if (!line.empty() && line.back() == '\r') line.pop_back();
		if (line.empty()) continue;
		rawLines.push_back(line);
		lines.push_back(wide(line));
	}
	ledger.close();
	unsigned failures = 0;
	std::vector<bool> failed(lines.size(), false);
	for (size_t position = lines.size(); position-- > 0;) {
		const std::wstring& entry = lines[position];
		std::vector<std::wstring> parts;
		size_t start = 0;
		for (size_t tab = entry.find(L'\t'); tab != std::wstring::npos; tab = entry.find(L'\t', start)) {
			parts.push_back(entry.substr(start, tab - start));
			start = tab + 1;
		}
		parts.push_back(entry.substr(start));
		bool ok = true;
		if (parts[0] == L"PROTECT" && parts.size() == 3) {
			if (GetFileAttributesW(parts[2].c_str()) != INVALID_FILE_ATTRIBUTES)
				ok = restoreSecurityFromSddl(parts[2], parts[1]);
		} else if ((parts[0] == L"ACE" || parts[0] == L"DENY") && parts.size() == 4) {
			ok = revokeLedgerAce(parts[3], parts[1], parts[2] == L"1");
		}
		if (!ok) {
			++failures;
			failed[position] = true;
		}
	}
	if (failures == 0) {
		DeleteFileW(ledgerPath.c_str());
	} else {
		const std::wstring tempPath = ledgerPath + L".tmp";
		bool written = false;
		{
			std::ofstream out(tempPath, std::ios::binary | std::ios::trunc);
			if (out) {
				for (size_t index = 0; index < rawLines.size(); ++index) {
					if (failed[index]) out << rawLines[index] << "\n";
				}
				written = static_cast<bool>(out.flush());
			}
		}
		if (!written || !MoveFileExW(tempPath.c_str(), ledgerPath.c_str(),
				MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
			DeleteFileW(tempPath.c_str());
		}
	}
	std::cout << "{\"ok\":" << (failures == 0 ? "true" : "false") << ",\"entries\":" << lines.size()
		<< ",\"failures\":" << failures << "}" << std::endl;
	return failures == 0 ? 0 : 3;
}

struct GrantPlan {
	Capability base;
	std::vector<Capability> roots;
};

// Adds a non-inheritable ancestorTraverseAccess ACE for sid on path unless one is present. Used
// for the per-command AppContainer profile folder, which DeleteAppContainerProfile removes on exit,
// so the ACE is not ledger-recorded.
bool grantEphemeralTraverse(const std::wstring& path, PSID sid) {
	Handle handle;
	if (!openForDacl(path, READ_CONTROL | WRITE_DAC, handle)) return false;
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
	if (GetSecurityInfo(handle.value, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl,
		nullptr, &descriptor) != ERROR_SUCCESS) return false;
	std::unique_ptr<void, decltype(&LocalFree)> guard(descriptor, &LocalFree);
	if (daclGrantsSid(dacl, sid, ancestorTraverseAccess)) return true;
	SECURITY_DESCRIPTOR_CONTROL control{};
	DWORD revision{};
	if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) return false;
	EXPLICIT_ACCESS_W access{};
	access.grfAccessPermissions = ancestorTraverseAccess;
	access.grfAccessMode = GRANT_ACCESS;
	access.grfInheritance = NO_INHERITANCE;
	access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
	access.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
	access.Trustee.ptstrName = static_cast<LPWSTR>(sid);
	PACL next = nullptr;
	if (SetEntriesInAclW(1, &access, dacl, &next) != ERROR_SUCCESS) return false;
	const bool written = writeDaclInPlace(handle.value, next, control);
	LocalFree(next);
	return written;
}

// PowerShell 5.1 normalizes $env:TEMP (%LOCALAPPDATA%\Packages\<profile>\AC\Temp) by reading the
// attributes of every ancestor, and both Packages and Packages\<profile> deny that to the token.
// Grant traverse + read-attributes (never list) on both: Packages for the base capability through
// the ledger, Packages\<profile> for the profile SID directly. Failures are recorded, not fatal.
void grantAppContainerTempAncestors(const Profile& profile, const Capability& base) {
	const std::wstring localAppData = envValue(L"LOCALAPPDATA");
	if (localAppData.empty() || profile.name.empty() || !profile.sid) return;
	const std::wstring packages = localAppData + L"\\Packages";
	const std::wstring profileDir = packages + L"\\" + profile.name;
	if (GetFileAttributesW(packages.c_str()) == INVALID_FILE_ATTRIBUTES) return;
	{
		MutexLock lock;
		if (!lockGrants(lock) || !stampAce(packages, base, ancestorTraverseAccess, NO_INHERITANCE)) {
			missingGrants.push_back(L"traverse:" + packages);
		}
	}
	if (GetFileAttributesW(profileDir.c_str()) != INVALID_FILE_ATTRIBUTES &&
		!grantEphemeralTraverse(profileDir, profile.sid)) {
		missingGrants.push_back(L"traverse:" + profileDir);
	}
}

// Applies every persistent grant for one spawn and returns the capabilities its token carries.
int applyPersistentGrants(const std::vector<std::wstring>& writable,
	const std::vector<std::wstring>& readonly, const std::vector<std::wstring>& gitProtected,
	GrantPlan& plan, const char*& code, const wchar_t*& operation,
	const std::vector<std::wstring>& denyRead = {}) {
	code = "LOWBOX_CAPABILITY";
	operation = L"DeriveCapabilitySidsFromName";
	if (!deriveCapability(baseCapabilityName(), plan.base)) return 1;
	std::vector<unsigned char> aapStorage;
	PSID allApplicationPackages = nullptr;
	if (!createWellKnownSidBuffer(WinBuiltinAnyPackageSid, aapStorage, allApplicationPackages)) return 1;
	MutexLock lock;
	operation = L"CreateMutexW(grants)";
	if (!lockGrants(lock)) return 1;
	// Canonicalise and drop roots nested inside another root of the same spawn: the outer
	// root's inheritable stamp already covers them.
	std::vector<std::wstring> canonical;
	for (const auto& raw : writable) {
		std::wstring path = fullPath(raw);
		while (path.size() > 3 && path.back() == L'\\') path.pop_back();
		if (path.empty()) continue;
		canonical.push_back(path);
	}
	std::vector<std::wstring> outer;
	for (const auto& path : canonical) {
		const std::wstring lowered = lowerPath(path);
		bool nested = false;
		for (const auto& other : canonical) {
			const std::wstring otherLowered = lowerPath(other);
			if (otherLowered != lowered && lowered.rfind(otherLowered + L"\\", 0) == 0) nested = true;
		}
		for (const auto& existing : outer) {
			if (lowerPath(existing) == lowered) nested = true;
		}
		if (!nested) outer.push_back(path);
	}
	for (const auto& path : outer) {
		code = "LOWBOX_BROAD_ROOT";
		operation = L"isBroadContainer(writable)";
		if (isBroadContainer(path)) {
			SetLastError(ERROR_ACCESS_DENIED);
			return 1;
		}
		code = "LOWBOX_ACL";
		operation = L"stampAce(writable)";
		if (containsReparsePoint(path)) {
			SetLastError(ERROR_ACCESS_DENIED);
			return 1;
		}
		Capability cap;
		if (!deriveCapability(rootCapabilityName(path), cap)) return 1;
		if (!stampAce(path, cap, writableRootAccess, SUB_CONTAINERS_AND_OBJECTS_INHERIT)) return 1;
		plan.roots.push_back(std::move(cap));
		stampAncestors(path, plan.base, ancestorTraverseAccess, allApplicationPackages);
	}
	for (const auto& raw : readonly) {
		const std::wstring path = fullPath(raw);
		const DWORD attributes = GetFileAttributesW(path.c_str());
		if (path.empty() || attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_DIRECTORY)) continue;
		if (isBroadContainer(path) || containsReparsePoint(path) ||
			!stampAce(path, plan.base, readonlyRootAccess, SUB_CONTAINERS_AND_OBJECTS_INHERIT)) {
			missingGrants.push_back(L"readonly:" + path);
			continue;
		}
		stampAncestors(path, plan.base, traverseOnlyAccess, allApplicationPackages);
	}
	grantUserConfigReads(plan.base, allApplicationPackages, denyRead);
	code = "LOWBOX_GIT_ACL";
	operation = L"protectGitSurfacePersistent";
	std::vector<std::wstring> containers;
	for (const auto& path : gitProtected) {
		if (!protectGitSurfacePersistent(path, plan.base)) return 1;
		std::wstring parent = fullPath(path);
		while (parent.size() > 3 && parent.back() == L'\\') parent.pop_back();
		const size_t slash = parent.find_last_of(L'\\');
		if (slash != std::wstring::npos && slash > 2) containers.push_back(parent.substr(0, slash));
	}
	operation = L"denyContainerDelete";
	for (const auto& container : containers) {
		if (!denyContainerDelete(container, plan.base)) return 1;
	}
	// Read denial runs last so its protected DACL overrides any writable/readonly grant inherited
	// from a parent root stamped above.
	code = "LOWBOX_DENY_ACL";
	operation = L"protectDenyReadPersistent";
	for (const auto& path : denyRead) {
		if (!protectDenyReadPersistent(path)) return 1;
	}
	return 0;
}

std::string missingGrantsJson() {
	std::string out = "[";
	for (size_t i = 0; i < missingGrants.size(); ++i) {
		if (i) out += ",";
		out += "\"" + jsonEscape(utf8(missingGrants[i])) + "\"";
	}
	return out + "]";
}

// ---- Git credential broker (#414) ----
// Requests are `key=value` lines terminated by a blank line; replies end at EOF.
constexpr DWORD CREDENTIAL_REQUEST_CAP = 16 * 1024;
constexpr DWORD CREDENTIAL_REPLY_CAP = 64 * 1024;
constexpr DWORD CREDENTIAL_TIMEOUT_MS = 30000;

bool hasRequestTerminator(const std::string& data) {
	return data.find("\n\n") != std::string::npos;
}

// Reads until a blank-line terminator, EOF, or the cap. Returns false on overflow.
bool readCredentialRequest(HANDLE pipe, std::string& out) {
	char buffer[4096];
	while (!hasRequestTerminator(out)) {
		DWORD got = 0;
		if (!ReadFile(pipe, buffer, sizeof(buffer), &got, nullptr) || got == 0) break;
		out.append(buffer, got);
		if (out.size() > CREDENTIAL_REQUEST_CAP) return false;
	}
	return hasRequestTerminator(out);
}

void readUntilEof(HANDLE handle, std::string& out, DWORD cap) {
	char buffer[4096];
	for (;;) {
		DWORD got = 0;
		if (!ReadFile(handle, buffer, sizeof(buffer), &got, nullptr) || got == 0) return;
		if (out.size() + got > cap) return;
		out.append(buffer, got);
	}
}

bool writeAll(HANDLE handle, const std::string& data) {
	size_t offset = 0;
	while (offset < data.size()) {
		DWORD wrote = 0;
		if (!WriteFile(handle, data.data() + offset, static_cast<DWORD>(data.size() - offset), &wrote,
			nullptr) || wrote == 0)
			return false;
		offset += wrote;
	}
	return true;
}

HANDLE openPipeClient(const std::wstring& name) {
	for (int attempt = 0; attempt < 50; ++attempt) {
		HANDLE pipe = CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0,
			nullptr);
		if (pipe != INVALID_HANDLE_VALUE) return pipe;
		if (GetLastError() != ERROR_PIPE_BUSY) return INVALID_HANDLE_VALUE;
		WaitNamedPipeW(name.c_str(), 200);
	}
	return INVALID_HANDLE_VALUE;
}

// `bound-lowbox credential-helper <op>`: git's credential helper inside the lowbox. Only `get`
// contacts the broker; store/erase are accepted and ignored so git never errors on them.
int runCredentialHelper(const std::wstring& op) {
	if (op != L"get") return 0;
	wchar_t pipeName[512]{};
	const DWORD length = GetEnvironmentVariableW(L"BOUND_CREDENTIAL_PIPE", pipeName, 512);
	if (length == 0 || length >= 512) return 1;
	std::string request;
	readUntilEof(GetStdHandle(STD_INPUT_HANDLE), request, CREDENTIAL_REQUEST_CAP);
	std::string normalized;
	for (char ch : request)
		if (ch != '\r') normalized.push_back(ch);
	while (!normalized.empty() && normalized.back() == '\n') normalized.pop_back();
	normalized = "bound-op=get\n" + normalized + "\n\n";
	Handle pipe;
	pipe.reset(openPipeClient(pipeName));
	if (pipe.value == INVALID_HANDLE_VALUE) return 1;
	if (!writeAll(pipe.value, normalized)) return 1;
	std::string reply;
	readUntilEof(pipe.value, reply, CREDENTIAL_REPLY_CAP);
	if (reply.empty()) return 1;
	return writeAll(GetStdHandle(STD_OUTPUT_HANDLE), reply) ? 0 : 1;
}

struct CredentialProxy {
	std::wstring name;
	PSECURITY_DESCRIPTOR descriptor = nullptr;
};

DWORD WINAPI credentialProxyThread(LPVOID raw) {
	auto* proxy = static_cast<CredentialProxy*>(raw);
	SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), proxy->descriptor, FALSE};
	for (;;) {
		Handle server;
		server.reset(CreateNamedPipeW(proxy->name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
			PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 4096,
			CREDENTIAL_TIMEOUT_MS, &attributes));
		if (server.value == INVALID_HANDLE_VALUE) return 1;
		if (!ConnectNamedPipe(server.value, nullptr) && GetLastError() != ERROR_PIPE_CONNECTED) continue;
		std::string request;
		std::string reply;
		// A stalled sandbox client must not hold the single pipe instance: a watchdog cancels this
		// thread's blocking I/O once CREDENTIAL_TIMEOUT_MS elapses for the whole exchange.
		struct Watchdog {
			HANDLE thread;
			HANDLE done;
		} watchdog{nullptr, CreateEventW(nullptr, TRUE, FALSE, nullptr)};
		DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(), &watchdog.thread, 0, FALSE,
			DUPLICATE_SAME_ACCESS);
		HANDLE watcher = (watchdog.done && watchdog.thread)
			? CreateThread(nullptr, 0,
				  [](LPVOID p) -> DWORD {
					  auto* w = static_cast<Watchdog*>(p);
					  if (WaitForSingleObject(w->done, CREDENTIAL_TIMEOUT_MS) == WAIT_TIMEOUT)
						  CancelSynchronousIo(w->thread);
					  return 0;
				  },
				  &watchdog, 0, nullptr)
			: nullptr;
		if (readCredentialRequest(server.value, request)) {
			Handle host;
			host.reset(openPipeClient(credentialBrokerPipe));
			if (host.value != INVALID_HANDLE_VALUE && writeAll(host.value, request))
				readUntilEof(host.value, reply, CREDENTIAL_REPLY_CAP);
		}
		if (!reply.empty()) writeAll(server.value, reply);
		if (watchdog.done) SetEvent(watchdog.done);
		if (watcher) {
			WaitForSingleObject(watcher, INFINITE);
			CloseHandle(watcher);
		}
		if (watchdog.thread) CloseHandle(watchdog.thread);
		if (watchdog.done) CloseHandle(watchdog.done);
		if (!reply.empty()) writeAll(server.value, reply);
		FlushFileBuffers(server.value);
		DisconnectNamedPipe(server.value);
	}
}

// Creates \\.\pipe\bound-cred-<random> whose DACL grants only the current user and this
// command's AppContainer SID, exports its name to the child, and proxies each connection to the
// host broker. Returns false (child gets no BOUND_CREDENTIAL_PIPE) on any failure.
bool startCredentialProxy(PSID appContainerSid) {
	SetEnvironmentVariableW(L"BOUND_CREDENTIAL_PIPE", nullptr);
	if (credentialBrokerPipe.empty() || !appContainerSid) return false;
	HANDLE token = nullptr;
	if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
	std::vector<unsigned char> userBuffer(256);
	DWORD needed = 0;
	const BOOL gotUser = GetTokenInformation(token, TokenUser, userBuffer.data(),
		static_cast<DWORD>(userBuffer.size()), &needed);
	CloseHandle(token);
	if (!gotUser) return false;
	LPWSTR userText = nullptr;
	LPWSTR containerText = nullptr;
	if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(userBuffer.data())->User.Sid, &userText))
		return false;
	if (!ConvertSidToStringSidW(appContainerSid, &containerText)) {
		LocalFree(userText);
		return false;
	}
	// GRGW for the AppContainer; the low-integrity mandatory label lets the lowbox token write.
	const std::wstring sddl = L"D:P(A;;GA;;;" + std::wstring(userText) + L")(A;;GRGW;;;" +
		std::wstring(containerText) + L")S:(ML;;NW;;;LW)";
	LocalFree(userText);
	LocalFree(containerText);
	auto* proxy = new CredentialProxy();
	if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1,
		&proxy->descriptor, nullptr)) {
		delete proxy;
		return false;
	}
	unsigned char random[16]{};
	if (BCryptGenRandom(nullptr, random, sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
		LocalFree(proxy->descriptor);
		delete proxy;
		return false;
	}
	wchar_t hex[33]{};
	for (int i = 0; i < 16; ++i) swprintf(hex + i * 2, 3, L"%02x", random[i]);
	proxy->name = std::wstring(L"\\\\.\\pipe\\bound-cred-") + hex;
	HANDLE thread = CreateThread(nullptr, 0, credentialProxyThread, proxy, 0, nullptr);
	if (!thread) {
		LocalFree(proxy->descriptor);
		delete proxy;
		return false;
	}
	CloseHandle(thread);
	// The proxy lives until this helper exits, which is after the child exits.
	SetEnvironmentVariableW(L"BOUND_CREDENTIAL_PIPE", proxy->name.c_str());
	return true;
}

int wmain(int argc, wchar_t** argv) {
	if (argc == 3 && std::wstring(argv[1]) == L"credential-helper") return runCredentialHelper(argv[2]);
	const int posixExit = lowbox_posix::maybeDispatchPosixTool(argc, argv);
	if (posixExit >= 0) return posixExit;
	// Test-only descendant used by the mandatory Windows oracle. Keeping this in
	// the already-built native helper removes nested PowerShell / Start-Process
	// parsing from the job-tree test: the process writes proof that it executed,
	// waits, then writes the escape sentinel unless the enclosing job kills it.
	if (argc == 8 && std::wstring(argv[1]) == L"test-descendant" &&
		std::wstring(argv[2]) == L"--started" && std::wstring(argv[4]) == L"--sentinel" &&
		std::wstring(argv[6]) == L"--delay-ms") {
		auto writeMarker = [](const wchar_t* path, const char* value) -> bool {
			Handle file;
			file.reset(CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
				CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
			if (file.value == INVALID_HANDLE_VALUE) return false;
			DWORD written = 0;
			const DWORD bytes = static_cast<DWORD>(strlen(value));
			return WriteFile(file.value, value, bytes, &written, nullptr) && written == bytes;
		};
		wchar_t* end = nullptr;
		const unsigned long delay = wcstoul(argv[7], &end, 10);
		if (!end || *end != L'\0' || delay > 120000) return 132;
		if (!writeMarker(argv[3], "running")) return 133;
		Sleep(static_cast<DWORD>(delay));
		return writeMarker(argv[5], "escaped") ? 0 : 134;
	}
	if (argc == 2 && std::wstring(argv[1]) == L"self-test-authority-journal") {
		return selfTestAuthorityJournal();
	}
	// self-test-git-config <config> <profileDir>: prints resolved Git config path targets, one per
	// line, tagged SKIP when grantUserConfigReads would refuse them (.git segment).
	if (argc == 4 && std::wstring(argv[1]) == L"self-test-git-config") {
		std::vector<std::wstring> visited, targets;
		collectGitConfigTargets(argv[2], argv[3], 0, visited, targets);
		for (const auto& target : targets) {
			std::wcout << (pathHasGitSegment(target) ? L"SKIP\t" : L"PATH\t") << target << L"\n";
		}
		return 0;
	}
	if (argc == 2 && std::wstring(argv[1]) == L"self-test-quote-argument") {
		// Each case is what CreateProcessW's command-line parser must split back into the
		// original argument; the empty string has to keep its argv slot.
		const std::pair<std::wstring, std::wstring> cases[] = {
			{L"", L"\"\""},
			{L"plain", L"plain"},
			{L"two words", L"\"two words\""},
			{L"say \"hi\"", L"\"say \\\"hi\\\"\""},
			{L"C:\\dir with space\\", L"\"C:\\dir with space\\\\\""},
		};
		for (const auto& [input, expected] : cases) {
			if (quoteArgument(input) != expected) {
				std::wcerr << L"quoteArgument mismatch for [" << input << L"]: " << quoteArgument(input)
					<< std::endl;
				std::cout << "{\"ok\":false}" << std::endl;
				return 1;
			}
		}
		std::cout << "{\"ok\":true}" << std::endl;
		return 0;
	}
	if (argc == 6 && std::wstring(argv[1]) == L"self-test-stamp-no-wdac" &&
		std::wstring(argv[2]) == L"--path" && std::wstring(argv[4]) == L"--test-namespace") {
		// Disable all token privileges (e.g. SeRestorePrivilege on elevated CI runners) so
		// FILE_FLAG_BACKUP_SEMANTICS cannot bypass the directory's DACL during the test.
		HANDLE token = nullptr;
		if (OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &token)) {
			AdjustTokenPrivileges(token, TRUE, nullptr, 0, nullptr, nullptr);
			CloseHandle(token);
		}
		testNamespace = argv[5];
		Capability cap;
		if (!deriveCapability(baseCapabilityName(), cap)) {
			std::cout << "{\"ok\":false,\"stage\":\"derive\"}" << std::endl;
			return 1;
		}
		const bool stamped = stampAce(fullPath(argv[3]), cap, readonlyRootAccess, SUB_CONTAINERS_AND_OBJECTS_INHERIT);
		const DWORD err = stamped ? ERROR_SUCCESS : GetLastError();
		std::cout << "{\"stamped\":" << (stamped ? "true" : "false") << ",\"win32\":" << err << "}" << std::endl;
		return stamped ? 1 : 0;
	}
	if ((argc == 2 || (argc == 4 && std::wstring(argv[2]) == L"--test-namespace")) &&
		std::wstring(argv[1]) == L"revoke-grants") {
		if (argc == 4) testNamespace = argv[3];
		return revokeGrants();
	}
	if (argc == 2 && std::wstring(argv[1]) == L"setup-host") {
		return reportHostGrants(ensureHostDeviceGrants(true));
	}
	if ((argc == 2 || (argc == 4 && std::wstring(argv[2]) == L"--test-namespace")) &&
		std::wstring(argv[1]) == L"cleanup-stale") {
		if (argc == 4) testNamespace = argv[3];
		DWORD unrecovered = 0;
		return recoverStaleAuthority(testNamespace, &unrecovered) && unrecovered == 0 ? 0 : 125;
	}
	if (argc == 2 && std::wstring(argv[1]) == L"check-host") {
		return reportHostGrants(ensureHostDeviceGrants(false));
	}
	if ((argc == 6 || argc == 8) && std::wstring(argv[1]) == L"inspect-cleanup" &&
		std::wstring(argv[2]) == L"--profile" && std::wstring(argv[4]) == L"--path" &&
		(argc == 6 || std::wstring(argv[6]) == L"--test-namespace")) {
		const std::wstring profileName = argv[3];
		if (argc == 8) testNamespace = argv[7];
		// Registration is represented by the per-SID AppContainer mapping under HKCU. SID
		// derivation alone is deterministic and therefore cannot answer whether the profile exists.
		PSID profileSid = nullptr;
		const HRESULT derived = DeriveAppContainerSidFromAppContainerName(profileName.c_str(), &profileSid);
		if (FAILED(derived) || !profileSid) {
			const DWORD derivedStatus = FAILED(derived) && HRESULT_FACILITY(derived) == FACILITY_WIN32
				? HRESULT_CODE(derived)
				: (FAILED(derived) ? static_cast<DWORD>(derived) : ERROR_INVALID_SID);
			return inspectCleanupFatal(L"DeriveAppContainerSidFromAppContainerName", derivedStatus);
		}
		LPWSTR profileSidString = nullptr;
		if (!ConvertSidToStringSidW(profileSid, &profileSidString) || !profileSidString) {
			const DWORD sidStringError = GetLastError();
			FreeSid(profileSid);
			return inspectCleanupFatal(L"ConvertSidToStringSidW", sidStringError);
		}
		const std::wstring profileMappingPath =
			L"Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings\\" +
			std::wstring(profileSidString);
		LocalFree(profileSidString);
		HKEY profileKey = nullptr;
		const LSTATUS profileStatus = RegOpenKeyExW(HKEY_CURRENT_USER, profileMappingPath.c_str(), 0,
			KEY_READ, &profileKey);
		const bool profileExists = profileStatus == ERROR_SUCCESS;
		if (profileKey) RegCloseKey(profileKey);
		if (!profileExists && profileStatus != ERROR_FILE_NOT_FOUND &&
			profileStatus != ERROR_PATH_NOT_FOUND) {
			FreeSid(profileSid);
			return inspectCleanupFatal(L"RegOpenKeyExW(profile mapping)", profileStatus);
		}


		bool lowboxAce = false;
		PSECURITY_DESCRIPTOR descriptor = nullptr;
		PACL dacl = nullptr;
		const DWORD aclStatus = GetNamedSecurityInfoW(argv[5], SE_FILE_OBJECT,
			DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl, nullptr, &descriptor);
		if (aclStatus != ERROR_SUCCESS) {
			FreeSid(profileSid);
			return inspectCleanupFatal(L"GetNamedSecurityInfoW", aclStatus);
		}
		for (DWORD index = 0; dacl && index < dacl->AceCount; ++index) {
			void* rawAce = nullptr;
			if (!GetAce(dacl, index, &rawAce)) continue;
			const auto* header = static_cast<ACE_HEADER*>(rawAce);
			PSID sid = nullptr;
			if (header->AceType == ACCESS_ALLOWED_ACE_TYPE) {
				sid = reinterpret_cast<PSID>(&static_cast<ACCESS_ALLOWED_ACE*>(rawAce)->SidStart);
			} else if (header->AceType == ACCESS_DENIED_ACE_TYPE) {
				sid = reinterpret_cast<PSID>(&static_cast<ACCESS_DENIED_ACE*>(rawAce)->SidStart);
			}
			if (sid && IsValidSid(sid) && *GetSidSubAuthorityCount(sid) >= 2 &&
				*GetSidSubAuthority(sid, 0) == SECURITY_APP_PACKAGE_BASE_RID &&
				*GetSidSubAuthority(sid, 1) == SECURITY_APP_PACKAGE_RID_COUNT) {
				lowboxAce = true;
				break;
			}
		}
		if (descriptor) LocalFree(descriptor);
		FreeSid(profileSid);
		const bool journalExists = GetFileAttributesW(authorityJournalPath(profileName).c_str()) !=
			INVALID_FILE_ATTRIBUTES;
		std::cout << "{\"Journal\":" << (journalExists ? "true" : "false")
			<< ",\"Profile\":" << (profileExists ? "true" : "false")
			<< ",\"LowboxAces\":" << (lowboxAce ? 1 : 0) << "}" << std::endl;
		return 0;
	}
	if (argc == 24 && std::wstring(argv[1]) == L"cleanup-watch" &&
		std::wstring(argv[2]) == L"--journal" && std::wstring(argv[4]) == L"--owner-pid" &&
		std::wstring(argv[6]) == L"--owner-created" &&
		std::wstring(argv[8]) == L"--job-handle" &&
		std::wstring(argv[10]) == L"--child-handle" &&
		std::wstring(argv[12]) == L"--control-read-handle" &&
		std::wstring(argv[14]) == L"--report-write-handle" &&
		std::wstring(argv[16]) == L"--ready-handle" &&
		std::wstring(argv[18]) == L"--authority-handle" &&
		std::wstring(argv[20]) == L"--authority-armed-handle" &&
		std::wstring(argv[22]) == L"--test-namespace") {
		testNamespace = argv[23];
		HANDLE job = INVALID_HANDLE_VALUE, child = INVALID_HANDLE_VALUE;
		HANDLE controlRead = INVALID_HANDLE_VALUE, reportWrite = INVALID_HANDLE_VALUE;
		HANDLE ready = INVALID_HANDLE_VALUE, authority = INVALID_HANDLE_VALUE;
		HANDLE authorityArmed = INVALID_HANDLE_VALUE;
		if (!parseInheritedHandle(argv[9], job) || !parseInheritedHandle(argv[11], child) ||
			!parseInheritedHandle(argv[13], controlRead) || !parseInheritedHandle(argv[15], reportWrite) ||
			!parseInheritedHandle(argv[17], ready) || !parseInheritedHandle(argv[19], authority) ||
			!parseInheritedHandle(argv[21], authorityArmed)) {
			std::wcerr << L"bound-lowbox cleanup-watch: invalid inherited handle argument" << std::endl;
			return 125;
		}
		return runCleanupWatcher(argv[3], wcstoul(argv[5], nullptr, 10),
			_wcstoui64(argv[7], nullptr, 10), job, child, controlRead, reportWrite, ready, authority,
			authorityArmed);
	}

	std::wstring cwd, shell, shellFlag, command, network;
	std::vector<std::wstring> writable, gitProtected, readonly, shellArgs, denyRead;
	for (int index = 1; index + 1 < argc; ++index) {
		if (std::wstring(argv[index]) == L"--control-handle") {
			parseControlFd(argv[index + 1], controlHandle);
			break;
		}
	}
	if (!parseArguments(argc, argv, controlHandle, cwd, shell, shellFlag, command, network, writable,
		gitProtected, readonly, shellArgs, testNamespace, denyRead)) {
		// Exit 125 used to be silent here. Name the failure on stderr, and on the control pipe when
		// --control-handle parsed, so the caller sees a protocol failure instead of a bare exit code.
		std::wcerr << L"bound-lowbox: invalid arguments; usage: bound-lowbox spawn --control-handle <fd> "
			L"--cwd <dir> --shell <exe> --shell-flag <flag> --command <cmd> --network open|blocked "
			L"--writable <dir>... [--readonly <dir>...] [--shell-arg <arg>...] [--git-protected <path>...] [--deny-read <path>...] | setup-host | check-host | revoke-grants" << std::endl;
		return fail("LOWBOX_ARGUMENTS", L"parseArguments", ERROR_INVALID_PARAMETER);
	}
	// Only an unenumerable journal directory refuses the spawn. A journal that cannot be read or
	// reclaimed belongs to another profile; recoverStaleAuthority reports it and this spawn mints
	// a fresh one (#779).
	if (!recoverStaleAuthority(testNamespace)) {
		return fail("LOWBOX_STALE_AUTHORITY", L"recoverStaleAuthority(enumerate journals)");
	}

	const HostGrants hostGrants = ensureHostDeviceGrants(true);
	if (hostGrants.nul == DeviceGrant::Missing) missingGrants.push_back(L"device:NUL");
	if (hostGrants.mountPointManager == DeviceGrant::Missing) {
		missingGrants.push_back(L"device:MountPointManager");
	}

	Profile profile;
	if (!createProfile(profile)) return fail("LOWBOX_PROFILE", L"CreateAppContainerProfile");

	AclScope aclScope;
	GrantPlan grantPlan;
	{
		const char* grantCode = nullptr;
		const wchar_t* grantOperation = nullptr;
		if (applyPersistentGrants(writable, readonly, gitProtected, grantPlan, grantCode, grantOperation, denyRead) != 0) {
			const DWORD win32 = GetLastError();
			return failAfterCheckedLocalAuthorityCleanup(grantCode, grantOperation, win32, profile, aclScope);
		}
	}
	grantAppContainerTempAncestors(profile, grantPlan.base);
	traceStage(L"grants-applied");
	{
		// Git for Windows runs hooks through `sh`; put the helper's own POSIX sh/bash/env
		// shims first on the child's PATH so hooks never need MSYS2 inside the lowbox (#347).
		wchar_t selfPath[MAX_PATH];
		std::wstring shimDir;
		const DWORD selfLength = GetModuleFileNameW(nullptr, selfPath, MAX_PATH);
		if (selfLength > 0 && selfLength < MAX_PATH &&
			lowbox_posix::materializePosixShimDir(selfPath, shimDir)) {
			std::vector<unsigned char> shimAapStorage;
			PSID shimAap = nullptr;
			if (createWellKnownSidBuffer(WinBuiltinAnyPackageSid, shimAapStorage, shimAap)) {
				MutexLock shimLock;
				if (lockGrants(shimLock)) stampAncestors(shimDir, grantPlan.base, traverseOnlyAccess, shimAap);
			}
			SetEnvironmentVariableW(L"BOUND_LOWBOX_SHIM_DIR", shimDir.c_str());
			SetEnvironmentVariableW(L"PATH", lowbox_posix::buildLowboxChildPathEnv(shimDir).c_str());
		} else {
			missingGrants.push_back(L"posix-shim");
		}
	}
	if (!credentialBrokerPipe.empty() && !startCredentialProxy(profile.sid)) {
		missingGrants.push_back(L"credential-broker");
	}
	Handle stdoutRead, stdoutWrite, stderrRead, stderrWrite, stdinNull;
	if (!makePipe(stdoutRead, stdoutWrite) || !makePipe(stderrRead, stderrWrite)) {
		const DWORD win32 = GetLastError();
		return failAfterCheckedLocalAuthorityCleanup("LOWBOX_PIPE", L"CreatePipe", win32, profile,
			aclScope);
	}
	SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
	stdinNull.value = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit,
		OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
	if (stdinNull.value == INVALID_HANDLE_VALUE) {
		const DWORD win32 = GetLastError();
		return failAfterCheckedLocalAuthorityCleanup("LOWBOX_PIPE", L"CreateFileW(NUL)", win32,
			profile, aclScope);
	}

	SECURITY_CAPABILITIES capabilities{};
	capabilities.AppContainerSid = profile.sid;
	std::vector<unsigned char> internetClientSid;
	std::vector<SID_AND_ATTRIBUTES> tokenCapabilities;
	tokenCapabilities.push_back({grantPlan.base.sid, SE_GROUP_ENABLED});
	for (const auto& cap : grantPlan.roots) tokenCapabilities.push_back({cap.sid, SE_GROUP_ENABLED});
	if (network == L"open") {
		SID_AND_ATTRIBUTES internetClient{};
		if (!createInternetClientCapability(internetClientSid, internetClient)) {
			const DWORD win32 = GetLastError();
			return failAfterCheckedLocalAuthorityCleanup("LOWBOX_CAPABILITY",
				L"CreateWellKnownSid(WinCapabilityInternetClientSid)", win32, profile, aclScope);
		}
		tokenCapabilities.push_back(internetClient);
	}
	capabilities.Capabilities = tokenCapabilities.data();
	capabilities.CapabilityCount = static_cast<DWORD>(tokenCapabilities.size());
	HANDLE inherited[] = {stdinNull.value, stdoutWrite.value, stderrWrite.value};
	SIZE_T bytes = 0;
	InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
	AttributeList attributes;
	attributes.value = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, bytes));
	if (!attributes.value || !InitializeProcThreadAttributeList(attributes.value, 2, 0, &bytes)) {
		const DWORD win32 = GetLastError();
		return failAfterCheckedLocalAuthorityCleanup("LOWBOX_ATTRIBUTES",
			L"InitializeProcThreadAttributeList", win32, profile, aclScope);
	}
	if (!UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
		&capabilities, sizeof(capabilities), nullptr, nullptr) ||
		!UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited,
			sizeof(inherited), nullptr, nullptr)) {
		const DWORD win32 = GetLastError();
		return failAfterCheckedLocalAuthorityCleanup("LOWBOX_ATTRIBUTES", L"UpdateProcThreadAttribute",
			win32, profile, aclScope);
	}

	STARTUPINFOEXW startup{};
	startup.StartupInfo.cb = sizeof(startup);
	startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
	startup.StartupInfo.hStdInput = stdinNull.value;
	startup.StartupInfo.hStdOutput = stdoutWrite.value;
	startup.StartupInfo.hStdError = stderrWrite.value;
	startup.lpAttributeList = attributes.value;

	Handle job;
	job.value = CreateJobObjectW(nullptr, nullptr);
	if (!job.value) {
		const DWORD win32 = GetLastError();
		return failAfterCheckedLocalAuthorityCleanup("LOWBOX_JOB", L"CreateJobObjectW", win32, profile,
			aclScope);
	}
	JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
	limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
	if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits,
		sizeof(limits))) {
		const DWORD win32 = GetLastError();
		return failAfterCheckedLocalAuthorityCleanup("LOWBOX_JOB", L"SetInformationJobObject", win32,
			profile, aclScope);
	}

	std::wstring commandLine = quoteArgument(shell);
	for (const auto& arg : shellArgs) commandLine += L" " + quoteArgument(arg);
	commandLine += L" " + quoteArgument(shellFlag) + L" " + quoteArgument(command);
	traceStage(L"create-process");
	PROCESS_INFORMATION process{};
	if (!CreateProcessW(nullptr, commandLine.data(), nullptr, nullptr, TRUE,
		EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, nullptr,
		cwd.c_str(), &startup.StartupInfo, &process)) {
		const DWORD win32 = GetLastError();
		return failAfterCheckedLocalAuthorityCleanup("LOWBOX_CREATE_PROCESS", L"CreateProcessW", win32,
			profile, aclScope);
	}
	Handle childProcess;
	childProcess.value = process.hProcess;
	Handle childThread;
	childThread.value = process.hThread;
	if (!AssignProcessToJobObject(job.value, childProcess.value)) {
		const DWORD win32 = GetLastError();
		return cleanupAuthorityAfterUncontainedSuspendedChildDeath(childProcess.value, 125,
			"LOWBOX_ASSIGN_JOB", L"AssignProcessToJobObject", win32, profile, aclScope);
	}
	traceStage(L"assigned");

	// Mandatory-oracle hook: create a real second process in the same job from
	// this unrestricted owner. AppContainer itself denies child creation
	// (ERROR_ACCESS_DENIED), so asking the sandboxed PowerShell to spawn a child
	// made the old oracle structurally impossible. The helper can construct the
	// exact two-process job before either thread runs, which tests the property we
	// care about: closing/cancelling the job kills every contained process.
	Handle testDescendantProcess;
	Handle testDescendantThread;
	wchar_t testStarted[32768]{};
	wchar_t testSentinel[32768]{};
	wchar_t testPidFile[32768]{};
	wchar_t testDelay[32]{};
	const DWORD startedLen = GetEnvironmentVariableW(L"BOUND_LOWBOX_TEST_DESCENDANT_STARTED",
		testStarted, 32768);
	if (startedLen > 0 && startedLen < 32768) {
		const DWORD sentinelLen = GetEnvironmentVariableW(L"BOUND_LOWBOX_TEST_DESCENDANT_SENTINEL",
			testSentinel, 32768);
		const DWORD pidLen = GetEnvironmentVariableW(L"BOUND_LOWBOX_TEST_DESCENDANT_PID", testPidFile,
			32768);
		const DWORD delayLen = GetEnvironmentVariableW(L"BOUND_LOWBOX_TEST_DESCENDANT_DELAY_MS",
			testDelay, 32);
		if (sentinelLen == 0 || pidLen == 0 || delayLen == 0) {
			return cleanupAuthorityAfterUncontainedSuspendedChildDeath(childProcess.value, 125,
				"LOWBOX_TEST_DESCENDANT_CONFIG", L"GetEnvironmentVariableW", ERROR_INVALID_DATA,
				profile, aclScope);
		}
		wchar_t executable[MAX_PATH]{};
		if (!GetModuleFileNameW(nullptr, executable, MAX_PATH)) {
			const DWORD win32 = GetLastError();
			return cleanupAuthorityAfterUncontainedSuspendedChildDeath(childProcess.value, 125,
				"LOWBOX_TEST_DESCENDANT_PATH", L"GetModuleFileNameW", win32, profile, aclScope);
		}
		std::wstring testCommand = quoteArgument(executable) + L" test-descendant --started " +
			quoteArgument(testStarted) + L" --sentinel " + quoteArgument(testSentinel) +
			L" --delay-ms " + quoteArgument(testDelay);
		STARTUPINFOW testStartup{};
		testStartup.cb = sizeof(testStartup);
		PROCESS_INFORMATION testProcess{};
		if (!CreateProcessW(nullptr, testCommand.data(), nullptr, nullptr, FALSE,
			CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, nullptr, cwd.c_str(),
			&testStartup, &testProcess)) {
			const DWORD win32 = GetLastError();
			return cleanupAuthorityAfterUncontainedSuspendedChildDeath(childProcess.value, 125,
				"LOWBOX_TEST_DESCENDANT_CREATE", L"CreateProcessW(test descendant)", win32, profile,
				aclScope);
		}
		testDescendantProcess.reset(testProcess.hProcess);
		testDescendantThread.reset(testProcess.hThread);
		if (!AssignProcessToJobObject(job.value, testDescendantProcess.value)) {
			const DWORD win32 = GetLastError();
			TerminateProcess(testDescendantProcess.value, 125);
			WaitForSingleObject(testDescendantProcess.value, LOWBOX_WATCHER_TIMEOUT_MS);
			return cleanupAuthorityAfterUncontainedSuspendedChildDeath(childProcess.value, 125,
				"LOWBOX_TEST_DESCENDANT_JOB", L"AssignProcessToJobObject(test descendant)", win32,
				profile, aclScope);
		}
		const std::string pid = std::to_string(testProcess.dwProcessId);
		Handle pidFile;
		pidFile.reset(CreateFileW(testPidFile, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
			nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
		DWORD written = 0;
		if (pidFile.value == INVALID_HANDLE_VALUE ||
			!WriteFile(pidFile.value, pid.data(), static_cast<DWORD>(pid.size()), &written, nullptr) ||
			written != pid.size()) {
			const DWORD win32 = GetLastError();
			TerminateJobObject(job.value, 125);
			return cleanupAuthorityAfterUncontainedSuspendedChildDeath(childProcess.value, 125,
				"LOWBOX_TEST_DESCENDANT_PID", L"WriteFile(test descendant pid)", win32, profile,
				aclScope);
		}
	}

	ULONGLONG ownerCreationTime = 0;
	if (!processCreationTime(GetCurrentProcess(), ownerCreationTime)) {
		const DWORD win32 = GetLastError();
		return cleanupAuthorityAfterUncontainedSuspendedChildDeath(childProcess.value, 125,
			"LOWBOX_OWNER_IDENTITY", L"GetProcessTimes", win32, profile, aclScope);
	}
	DWORD childPid = GetProcessId(childProcess.value);
	ULONGLONG childCreationTime = 0;
	if (childPid == 0 || !processCreationTime(childProcess.value, childCreationTime)) {
		const DWORD win32 = GetLastError();
		return cleanupAuthorityAfterUncontainedSuspendedChildDeath(childProcess.value, 125,
			"LOWBOX_CHILD_IDENTITY", L"GetProcessTimes", win32, profile, aclScope);
	}
	traceStage(L"journal");
	std::wstring journalPath;
	if (!persistAuthorityJournal(profile, aclScope, journalPath, AuthorityJournalState::Transferring,
		GetCurrentProcessId(), ownerCreationTime, 0, 0, childPid, childCreationTime, false)) {
		const DWORD win32 = GetLastError();
		return failAfterDurableAuthorityJournal("LOWBOX_CLEANUP_JOURNAL", L"persistAuthorityJournal",
			win32, job.value, childProcess.value, 125, profile, aclScope);
	}
	wchar_t executable[MAX_PATH]{};
	if (!GetModuleFileNameW(nullptr, executable, MAX_PATH)) {
		const DWORD win32 = GetLastError();
		return failAfterDurableAuthorityJournal("LOWBOX_WATCHER", L"GetModuleFileNameW", win32,
			job.value, childProcess.value, 125, profile, aclScope);
	}
	cleanupJournalPath = journalPath;
	std::vector<std::wstring> pinned = gitProtected;
	pinned.insert(pinned.end(), denyRead.begin(), denyRead.end());
	if (!writeGitPins(journalPath + L".pins", pinned)) {
		const DWORD win32 = GetLastError();
		return failAfterDurableAuthorityJournal("LOWBOX_WATCHER", L"writeGitPins", win32,
			job.value, childProcess.value, 125, profile, aclScope);
	}
	traceStage(L"watcher-start");
	const WatcherStartResult watcherStart =
		startCleanupWatcher(executable, journalPath, profile.name, job.value, childProcess.value,
			cleanupWatcher);
	if (watcherStart.outcome == WatcherStartOutcome::FailedPreTransfer) {
		return failAfterDurableAuthorityJournal("LOWBOX_WATCHER", L"startCleanupWatcher",
			watcherStart.win32, job.value, childProcess.value, 125, profile, aclScope);
	}
	if (watcherStart.outcome == WatcherStartOutcome::FailedAfterWatcherCleanup) {
		return fail("LOWBOX_WATCHER", L"startCleanupWatcher", watcherStart.win32);
	}
	if (watcherStart.outcome == WatcherStartOutcome::IndeterminateWatcherOwned) {
		return failWithoutAuthorityMutation("LOWBOX_WATCHER_INDETERMINATE", L"startCleanupWatcher",
			watcherStart.win32);
	}
	if (watcherStart.outcome != WatcherStartOutcome::ConfirmedArmed) {
		return failWithoutAuthorityMutation("LOWBOX_WATCHER_INVALID_OUTCOME", L"startCleanupWatcher",
			ERROR_INVALID_STATE);
	}
	// ConfirmedArmed transfers practical ownership completely. The watcher already holds duplicate
	// handles and reports terminal status; the owner must not retain handles that block profile deletion.
	childProcess.reset();
	job.reset();
	wchar_t failAfterWatcher[2]{};
	if (GetEnvironmentVariableW(L"BOUND_LOWBOX_TEST_FAIL_AFTER_WATCHER", failAfterWatcher, 2) > 0) {
		writeControl("{\"ok\":true,\"pid\":" + std::to_string(process.dwProcessId) +
			",\"profile\":\"" + jsonEscape(utf8(profile.name)) + "\",\"aclWrites\":" + std::to_string(aclWrites) + ",\"missingGrants\":" +
			missingGrantsJson() + "}");
		Sleep(250);
		requestArmedWatcherCancelAndObserve();
	}

	stdoutWrite.reset();
	stderrWrite.reset();
	Handle stdoutThread, stderrThread;
	auto* stdoutContext = new ForwardContext{stdoutRead.value, GetStdHandle(STD_OUTPUT_HANDLE)};
	stdoutThread.value = CreateThread(nullptr, 0, forwardPipe, stdoutContext, 0, nullptr);
	if (!stdoutThread.value) delete stdoutContext;
	auto* stderrContext = new ForwardContext{stderrRead.value, GetStdHandle(STD_ERROR_HANDLE)};
	stderrThread.value = CreateThread(nullptr, 0, forwardPipe, stderrContext, 0, nullptr);
	if (!stderrThread.value) delete stderrContext;
	if (!stdoutThread.value || !stderrThread.value) {
		const DWORD win32 = GetLastError();
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_FORWARD\",\"operation\":\"CreateThread\",\"win32\":" +
			std::to_string(win32) + ",\"message\":\"" + jsonEscape(utf8(windowsMessage(win32))) + "\"}");
		requestArmedWatcherCancelAndObserve();
	}

	if (testDescendantThread.value &&
		ResumeThread(testDescendantThread.value) == static_cast<DWORD>(-1)) {
		const DWORD win32 = GetLastError();
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_TEST_DESCENDANT_RESUME\",\"operation\":\"ResumeThread(test descendant)\",\"win32\":" +
			std::to_string(win32) + ",\"message\":\"" + jsonEscape(utf8(windowsMessage(win32))) + "\"}");
		requestArmedWatcherCancelAndObserve();
	}
	testDescendantThread.reset();
	// The job is the lifetime authority after resume; retaining a separate owner
	// handle would keep the terminated process object resolvable after the watcher
	// has killed the job and reintroduce the handle-pinned liveness ambiguity the
	// oracle was rewritten to eliminate.
	testDescendantProcess.reset();
	if (ResumeThread(childThread.value) == static_cast<DWORD>(-1)) {
		const DWORD win32 = GetLastError();
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_RESUME\",\"operation\":\"ResumeThread\",\"win32\":" +
			std::to_string(win32) + ",\"message\":\"" + jsonEscape(utf8(windowsMessage(win32))) + "\"}");
		requestArmedWatcherCancelAndObserve();
	}
	childThread.reset();
	writeControl("{\"ok\":true,\"pid\":" + std::to_string(process.dwProcessId) +
		",\"profile\":\"" + jsonEscape(utf8(profile.name)) + "\",\"aclWrites\":" + std::to_string(aclWrites) + ",\"missingGrants\":" +
		missingGrantsJson() + "}");
	WatcherTerminalReport report{};
	const WatcherTerminalStatus watcherStatus = awaitArmedWatcherTerminalStatus(report, INFINITE);
	if (watcherStatus == WatcherTerminalStatus::CleanupFailed) {
		writeControl("{\"ok\":false,\"code\":\"LOWBOX_WATCHER_CLEANUP\",\"operation\":\"" +
			jsonEscape(utf8(report.operation)) + "\",\"win32\":" + std::to_string(report.win32) +
			",\"hresult\":" + std::to_string(report.hresult) + "}");
	}
	if (watcherStatus != WatcherTerminalStatus::CleanupComplete) reportArmedWatcherAbnormalExit();
	WaitForSingleObject(stdoutThread.value, INFINITE);
	WaitForSingleObject(stderrThread.value, INFINITE);
	return static_cast<int>(report.childExitCode);
}
