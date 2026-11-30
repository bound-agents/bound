// lowbox-posix-sh.hpp: a self-contained POSIX shell subset plus an `env`
// runner for Windows AppContainer (lowbox) children.
//
// MSYS2 `sh.exe` dies with STATUS_DLL_INIT_FAILED (0xC0000142) inside an
// AppContainer, so Git hooks (`#!/bin/sh`, `#!/usr/bin/env sh`) cannot run.
// bound-lowbox materializes copies of itself named sh.exe / bash.exe / env.exe
// into a package-readable directory, puts that directory first on the child
// PATH, and dispatches here when invoked under one of those names (#347).
//
// Standard C++17 + Win32 only; MSVC `/std:c++17 /EHsc`.
#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwctype>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <regex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#pragma comment(lib, "advapi32.lib")

namespace lowbox_posix {
namespace detail {

constexpr DWORD kDllInitFailed = 0xC0000142u;

struct ExitEx { int code; };
struct BreakEx { int n; };
struct ContinueEx { int n; };
struct ReturnEx { int code; };
struct ParseError { std::string msg; };

// ---------------------------------------------------------------- strings

inline std::string toUtf8(const std::wstring& w) {
	if (w.empty()) return {};
	int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
	std::string s((size_t)n, '\0');
	WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), &s[0], n, nullptr, nullptr);
	return s;
}
inline std::wstring toWide(const std::string& s) {
	if (s.empty()) return {};
	int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
	std::wstring w((size_t)n, L'\0');
	MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &w[0], n);
	return w;
}
inline std::wstring lowerW(std::wstring s) {
	for (auto& c : s) c = (wchar_t)towlower(c);
	return s;
}
inline std::string lowerA(std::string s) {
	for (auto& c : s) c = (char)tolower((unsigned char)c);
	return s;
}
inline bool ieqW(const std::wstring& a, const std::wstring& b) { return lowerW(a) == lowerW(b); }
inline bool startsWith(const std::string& s, const char* p) { return s.compare(0, strlen(p), p) == 0; }
inline bool startsWithW(const std::wstring& s, const wchar_t* p) { return s.compare(0, wcslen(p), p) == 0; }
inline size_t minSz(size_t a, size_t b) { return a < b ? a : b; }
inline bool isNameStart(char c) { return isalpha((unsigned char)c) || c == '_'; }
inline bool isNameChar(char c) { return isalnum((unsigned char)c) || c == '_'; }
inline bool isName(const std::string& s) {
	if (s.empty() || !isNameStart(s[0])) return false;
	for (char c : s)
		if (!isNameChar(c)) return false;
	return true;
}
inline bool allDigits(const std::string& s) {
	if (s.empty()) return false;
	for (char c : s)
		if (!isdigit((unsigned char)c)) return false;
	return true;
}
inline std::vector<std::wstring> splitW(const std::wstring& s, wchar_t sep) {
	std::vector<std::wstring> out;
	size_t i = 0;
	while (true) {
		size_t k = s.find(sep, i);
		out.push_back(s.substr(i, k == std::wstring::npos ? std::wstring::npos : k - i));
		if (k == std::wstring::npos) break;
		i = k + 1;
	}
	return out;
}
inline std::vector<std::string> splitLines(const std::string& s, bool& trailingNl) {
	std::vector<std::string> out;
	trailingNl = !s.empty() && s.back() == '\n';
	size_t i = 0;
	while (i < s.size()) {
		size_t k = s.find('\n', i);
		std::string line = s.substr(i, k == std::string::npos ? std::string::npos : k - i);
		if (!line.empty() && line.back() == '\r') line.pop_back();
		out.push_back(line);
		if (k == std::string::npos) break;
		i = k + 1;
	}
	return out;
}

// ---------------------------------------------------------------- paths

inline const std::wstring& selfExe() {
	static const std::wstring p = [] {
		std::wstring b(32768, L'\0');
		DWORD n = GetModuleFileNameW(nullptr, &b[0], (DWORD)b.size());
		b.resize(n);
		return b;
	}();
	return p;
}
inline std::wstring dirOf(const std::wstring& p) {
	size_t k = p.find_last_of(L"\\/");
	return k == std::wstring::npos ? L"." : p.substr(0, k);
}
inline std::wstring baseOfW(const std::wstring& p) {
	size_t k = p.find_last_of(L"\\/");
	return k == std::wstring::npos ? p : p.substr(k + 1);
}
inline std::wstring stemLower(const std::wstring& p) {
	std::wstring b = lowerW(baseOfW(p));
	if (b.size() > 4 && b.compare(b.size() - 4, 4, L".exe") == 0) b.resize(b.size() - 4);
	return b;
}
inline const std::wstring& selfDir() {
	static const std::wstring d = dirOf(selfExe());
	return d;
}
inline std::wstring normDir(std::wstring p) {
	if (p.size() >= 2 && p.front() == L'"' && p.back() == L'"') p = p.substr(1, p.size() - 2);
	for (auto& c : p)
		if (c == L'/') c = L'\\';
	while (p.size() > 3 && p.back() == L'\\') p.pop_back();
	return lowerW(p);
}
inline bool attrsOf(const std::wstring& p, DWORD& a) {
	a = GetFileAttributesW(p.c_str());
	return a != INVALID_FILE_ATTRIBUTES;
}
inline bool isFileW(const std::wstring& p) {
	DWORD a;
	return attrsOf(p, a) && !(a & FILE_ATTRIBUTE_DIRECTORY);
}
inline bool isDirW(const std::wstring& p) {
	DWORD a;
	return attrsOf(p, a) && (a & FILE_ATTRIBUTE_DIRECTORY);
}
inline std::wstring tempDirW() {
	wchar_t b[MAX_PATH + 2];
	DWORD n = GetTempPathW(MAX_PATH + 1, b);
	std::wstring s(b, n);
	while (s.size() > 3 && (s.back() == L'\\' || s.back() == L'/')) s.pop_back();
	return s;
}
inline std::wstring mapPathW(const std::wstring& p) {
	if (p == L"/dev/null") return L"NUL";
	if (p.size() >= 2 && p[0] == L'/' && iswalpha(p[1]) && (p.size() == 2 || p[2] == L'/')) {
		std::wstring r;
		r += (wchar_t)towupper(p[1]);
		r += L":";
		r += p.size() == 2 ? std::wstring(L"/") : p.substr(2);
		return r;
	}
	if (p == L"/tmp" || startsWithW(p, L"/tmp/")) return tempDirW() + p.substr(4);
	return p;
}
inline std::wstring mapPath(const std::string& p) { return mapPathW(toWide(p)); }
inline std::string posixify(const std::wstring& p) {
	std::string s = toUtf8(p);
	for (auto& c : s)
		if (c == '\\') c = '/';
	return s;
}
inline std::string cwdPosix() {
	std::wstring b(32768, L'\0');
	DWORD n = GetCurrentDirectoryW((DWORD)b.size(), &b[0]);
	b.resize(n);
	return posixify(b);
}
inline std::wstring cwdW() {
	std::wstring b(32768, L'\0');
	DWORD n = GetCurrentDirectoryW((DWORD)b.size(), &b[0]);
	b.resize(n);
	return b;
}

// ---------------------------------------------------------------- handle I/O

inline bool validH(HANDLE h) { return h != nullptr && h != INVALID_HANDLE_VALUE; }
inline void writeAll(HANDLE h, const std::string& s) {
	if (!validH(h) || s.empty()) return;
	DWORD mode;
	if (GetConsoleMode(h, &mode)) {
		std::wstring w = toWide(s);
		DWORD wr;
		WriteConsoleW(h, w.data(), (DWORD)w.size(), &wr, nullptr);
		return;
	}
	size_t off = 0;
	while (off < s.size()) {
		DWORD wr = 0;
		if (!WriteFile(h, s.data() + off, (DWORD)minSz(s.size() - off, 1 << 20), &wr, nullptr) || wr == 0) return;
		off += wr;
	}
}
inline std::string readAll(HANDLE h) {
	std::string out;
	if (!validH(h)) return out;
	char buf[8192];
	DWORD n;
	while (ReadFile(h, buf, sizeof buf, &n, nullptr) && n > 0) out.append(buf, n);
	return out;
}
inline bool readFileW(const std::wstring& p, std::string& out) {
	HANDLE h = CreateFileW(p.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
		OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
	if (!validH(h)) return false;
	out = readAll(h);
	CloseHandle(h);
	return true;
}
inline bool writeFileW(const std::wstring& p, const std::string& data) {
	HANDLE h = CreateFileW(p.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
	if (!validH(h)) return false;
	writeAll(h, data);
	CloseHandle(h);
	return true;
}

// ---------------------------------------------------------------- processes

inline std::wstring quoteArg(const std::wstring& a) {
	if (!a.empty() && a.find_first_of(L" \t\n\v\"") == std::wstring::npos) return a;
	std::wstring r = L"\"";
	for (size_t i = 0;; i++) {
		size_t bs = 0;
		while (i < a.size() && a[i] == L'\\') {
			i++;
			bs++;
		}
		if (i == a.size()) {
			r.append(bs * 2, L'\\');
			break;
		}
		if (a[i] == L'"') {
			r.append(bs * 2 + 1, L'\\');
			r += L'"';
		} else {
			r.append(bs, L'\\');
			r += a[i];
		}
	}
	r += L'"';
	return r;
}
inline std::wstring comspec() {
	wchar_t b[MAX_PATH * 2];
	DWORD n = GetEnvironmentVariableW(L"ComSpec", b, MAX_PATH * 2);
	if (n > 0 && n < MAX_PATH * 2) return std::wstring(b, n);
	n = GetSystemDirectoryW(b, MAX_PATH);
	return std::wstring(b, n) + L"\\cmd.exe";
}
using EnvList = std::vector<std::pair<std::wstring, std::wstring>>;
inline EnvList processEnv() {
	EnvList env;
	LPWCH blk = GetEnvironmentStringsW();
	if (!blk) return env;
	for (const wchar_t* p = blk; *p; p += wcslen(p) + 1) {
		std::wstring e = p;
		if (e.empty() || e[0] == L'=') continue;
		size_t k = e.find(L'=');
		if (k == std::wstring::npos) continue;
		env.push_back({e.substr(0, k), e.substr(k + 1)});
	}
	FreeEnvironmentStringsW(blk);
	return env;
}
inline std::wstring envGet(const EnvList& env, const wchar_t* name) {
	for (auto& kv : env)
		if (ieqW(kv.first, name)) return kv.second;
	return L"";
}
inline std::wstring envBlock(EnvList env) {
	std::stable_sort(env.begin(), env.end(), [](const auto& a, const auto& b) { return lowerW(a.first) < lowerW(b.first); });
	std::wstring blk;
	for (auto& kv : env) {
		blk += kv.first + L"=" + kv.second;
		blk += L'\0';
	}
	blk += L'\0';
	if (blk.size() < 2) blk += L'\0';
	return blk;
}
struct Io {
	HANDLE in;
	HANDLE out;
	HANDLE err;
};
// Spawns argv (argv[0] = absolute image path) and waits INFINITE. Returns the
// raw exit code; ok=false (and the Win32 error in the return value) when
// CreateProcessW itself failed.
inline DWORD spawnProc(const std::vector<std::wstring>& argv, bool cmdWrap, const Io& io, const std::wstring* env, bool& ok) {
	std::wstring app, cl;
	if (cmdWrap) {
		app = comspec();
		std::wstring inner;
		for (size_t i = 0; i < argv.size(); i++) {
			if (i) inner += L' ';
			inner += quoteArg(argv[i]);
		}
		cl = quoteArg(app) + L" /d /s /c \"" + inner + L"\"";
	} else {
		app = argv[0];
		for (size_t i = 0; i < argv.size(); i++) {
			if (i) cl += L' ';
			cl += quoteArg(argv[i]);
		}
	}
	STARTUPINFOW si{};
	si.cb = sizeof si;
	si.dwFlags = STARTF_USESTDHANDLES;
	HANDLE src[3] = {io.in, io.out, io.err};
	HANDLE dup[3] = {nullptr, nullptr, nullptr};
	HANDLE self = GetCurrentProcess();
	for (int k = 0; k < 3; k++)
		if (validH(src[k])) DuplicateHandle(self, src[k], self, &dup[k], 0, TRUE, DUPLICATE_SAME_ACCESS);
	si.hStdInput = dup[0];
	si.hStdOutput = dup[1];
	si.hStdError = dup[2];
	std::vector<wchar_t> buf(cl.begin(), cl.end());
	buf.push_back(0);
	PROCESS_INFORMATION pi{};
	BOOL r = CreateProcessW(app.c_str(), buf.data(), nullptr, nullptr, TRUE, CREATE_UNICODE_ENVIRONMENT,
		env ? (LPVOID)env->c_str() : nullptr, nullptr, &si, &pi);
	DWORD le = GetLastError();
	for (int k = 0; k < 3; k++)
		if (dup[k]) CloseHandle(dup[k]);
	if (!r) {
		ok = false;
		return le;
	}
	ok = true;
	CloseHandle(pi.hThread);
	WaitForSingleObject(pi.hProcess, INFINITE);
	DWORD code = 1;
	GetExitCodeProcess(pi.hProcess, &code);
	CloseHandle(pi.hProcess);
	return code;
}
inline int mapExit(DWORD code) { return code <= 255 ? (int)code : 255; }

inline bool isShellName(const std::wstring& name) {
	std::wstring s = stemLower(name);
	return s == L"sh" || s == L"bash";
}
inline bool isEnvName(const std::wstring& name) { return stemLower(name) == L"env"; }
inline bool isGitUsrBinShell(const std::wstring& path) {
	std::wstring p = normDir(path);
	if (p.find(L"\\usr\\bin\\") == std::wstring::npos) return false;
	std::wstring s = stemLower(p);
	return s == L"sh" || s == L"bash" || s == L"env";
}
// Command prefix that re-enters this binary as `tool` ("sh" or "env").
inline std::vector<std::wstring> selfInvoke(const std::wstring& tool) {
	std::wstring st = stemLower(selfExe());
	if (st == L"sh" || st == L"bash" || st == L"env") {
		std::wstring c = selfDir() + L"\\" + tool + L".exe";
		if (isFileW(c)) return {c};
	}
	return {selfExe(), tool == L"env" ? L"posix-env" : L"posix-sh"};
}
inline std::wstring findExecutable(std::wstring name, const std::wstring& pathVal, const std::wstring& pathext) {
	auto exts = splitW(pathext.empty() ? std::wstring(L".COM;.EXE;.BAT;.CMD") : pathext, L';');
	auto tryP = [&](const std::wstring& p) -> std::wstring {
		for (auto& e : exts) {
			if (e.empty()) continue;
			if (isFileW(p + e)) return p + e;
		}
		if (isFileW(p)) return p;
		return L"";
	};
	bool hasSep = name.find_first_of(L"\\/") != std::wstring::npos || (name.size() > 1 && name[1] == L':');
	if (hasSep) {
		std::wstring r = tryP(mapPathW(name));
		if (!r.empty()) return r;
		std::wstring ln = lowerW(name);
		for (auto& c : ln)
			if (c == L'\\') c = L'/';
		if (startsWithW(ln, L"/bin/") || startsWithW(ln, L"/usr/bin/") || startsWithW(ln, L"/usr/local/bin/"))
			name = baseOfW(name);
		else
			return L"";
	}
	std::wstring st = stemLower(name);
	bool shellish = st == L"sh" || st == L"bash" || st == L"env";
	std::wstring self = normDir(selfDir());
	for (auto d : splitW(pathVal, L';')) {
		if (d.size() >= 2 && d.front() == L'"' && d.back() == L'"') d = d.substr(1, d.size() - 2);
		if (d.empty()) continue;
		if (!shellish && normDir(d) == self) continue;
		std::wstring r = tryP(d + L"\\" + name);
		if (r.empty()) continue;
		if (shellish && isGitUsrBinShell(r)) continue;
		return r;
	}
	return L"";
}
inline std::vector<std::wstring> splitWordsW(const std::wstring& s) {
	std::vector<std::wstring> out;
	std::wstring cur;
	bool has = false;
	for (size_t i = 0; i < s.size(); i++) {
		wchar_t c = s[i];
		if (c == L'\'') {
			size_t k = s.find(L'\'', i + 1);
			if (k == std::wstring::npos) k = s.size();
			cur += s.substr(i + 1, k - i - 1);
			has = true;
			i = k;
		} else if (c == L'"') {
			has = true;
			for (i++; i < s.size() && s[i] != L'"'; i++) {
				if (s[i] == L'\\' && i + 1 < s.size()) i++;
				cur += s[i];
			}
		} else if (c == L'\\' && i + 1 < s.size()) {
			cur += s[++i];
			has = true;
		} else if (c == L' ' || c == L'\t' || c == L'\n') {
			if (has) out.push_back(cur);
			cur.clear();
			has = false;
		} else {
			cur += c;
			has = true;
		}
	}
	if (has) out.push_back(cur);
	return out;
}
// Decide how to launch `path`: native PE, .cmd/.bat through cmd.exe, or a
// `#!` script through its interpreter. `prefix` precedes `path` in argv.
inline bool resolveLaunch(const std::wstring& path, const std::wstring& pathVal, const std::wstring& pathext, bool forEnv,
	std::vector<std::wstring>& prefix, bool& cmdWrap, int& ec, std::string& msg) {
	prefix.clear();
	cmdWrap = false;
	std::wstring lp = lowerW(path);
	if (lp.size() > 4 && (lp.compare(lp.size() - 4, 4, L".cmd") == 0 || lp.compare(lp.size() - 4, 4, L".bat") == 0)) {
		cmdWrap = true;
		return true;
	}
	std::string head;
	HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
		OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
	if (validH(h)) {
		char buf[512];
		DWORD n = 0;
		if (ReadFile(h, buf, sizeof buf, &n, nullptr)) head.assign(buf, n);
		CloseHandle(h);
	} else {
		ec = 126;
		msg = "cannot open";
		return false;
	}
	if (head.size() >= 2 && head[0] == 'M' && head[1] == 'Z') return true;
	if (head.size() >= 2 && head[0] == '#' && head[1] == '!') {
		size_t e = head.find('\n');
		std::string line = head.substr(2, e == std::string::npos ? std::string::npos : e - 2);
		if (!line.empty() && line.back() == '\r') line.pop_back();
		auto toks = splitWordsW(toWide(line));
		if (toks.empty()) {
			prefix = selfInvoke(L"sh");
			return true;
		}
		std::wstring interp = toks[0];
		std::vector<std::wstring> rest(toks.begin() + 1, toks.end());
		if (isEnvName(interp)) {
			while (!rest.empty() && rest[0].size() > 1 && rest[0][0] == L'-') rest.erase(rest.begin());
			if (rest.empty()) {
				ec = 127;
				msg = "bad interpreter";
				return false;
			}
			interp = rest[0];
			rest.erase(rest.begin());
		}
		if (isShellName(interp)) {
			prefix = selfInvoke(L"sh");
			prefix.insert(prefix.end(), rest.begin(), rest.end());
			return true;
		}
		std::wstring w = findExecutable(interp, pathVal, pathext);
		if (w.empty()) w = findExecutable(baseOfW(interp), pathVal, pathext);
		if (w.empty()) {
			ec = 127;
			msg = toUtf8(interp) + ": bad interpreter: No such file or directory";
			return false;
		}
		prefix.push_back(w);
		prefix.insert(prefix.end(), rest.begin(), rest.end());
		return true;
	}
	if (forEnv) {
		ec = 126;
		msg = "Permission denied";
		return false;
	}
	prefix = selfInvoke(L"sh");
	return true;
}

// ---------------------------------------------------------------- glob

inline bool classMatch(const std::string& cls, char ch) {
	unsigned char c = (unsigned char)ch;
	if (cls == "alpha") return isalpha(c) != 0;
	if (cls == "digit") return isdigit(c) != 0;
	if (cls == "alnum") return isalnum(c) != 0;
	if (cls == "upper") return isupper(c) != 0;
	if (cls == "lower") return islower(c) != 0;
	if (cls == "space") return isspace(c) != 0;
	if (cls == "blank") return c == ' ' || c == '\t';
	if (cls == "punct") return ispunct(c) != 0;
	if (cls == "xdigit") return isxdigit(c) != 0;
	return false;
}
inline bool globMatch(const std::string& p, const std::string& s, size_t pi = 0, size_t si = 0) {
	while (pi < p.size()) {
		char c = p[pi];
		if (c == '*') {
			while (pi < p.size() && p[pi] == '*') pi++;
			if (pi == p.size()) return true;
			for (size_t k = si; k <= s.size(); k++)
				if (globMatch(p, s, pi, k)) return true;
			return false;
		}
		if (si >= s.size()) return false;
		if (c == '?') {
			pi++;
			si++;
			continue;
		}
		if (c == '[') {
			size_t j = pi + 1;
			bool neg = false;
			if (j < p.size() && (p[j] == '!' || p[j] == '^')) {
				neg = true;
				j++;
			}
			size_t q = j;
			if (q < p.size() && p[q] == ']') q++;
			while (q < p.size() && p[q] != ']') {
				if (p[q] == '[' && q + 1 < p.size() && p[q + 1] == ':') {
					size_t e = p.find(":]", q + 2);
					if (e != std::string::npos) {
						q = e + 2;
						continue;
					}
				}
				if (p[q] == '\\') q++;
				q++;
			}
			if (q >= p.size()) {
				if (s[si] != '[') return false;
				pi++;
				si++;
				continue;
			}
			bool m = false;
			for (size_t r = j; r < q;) {
				if (p[r] == '[' && r + 1 < q && p[r + 1] == ':') {
					size_t e = p.find(":]", r + 2);
					if (e != std::string::npos && e < q) {
						if (classMatch(p.substr(r + 2, e - r - 2), s[si])) m = true;
						r = e + 2;
						continue;
					}
				}
				char lo = p[r];
				if (lo == '\\' && r + 1 < q) lo = p[++r];
				if (r + 2 < q && p[r + 1] == '-') {
					char hi = p[r + 2];
					if ((unsigned char)lo <= (unsigned char)s[si] && (unsigned char)s[si] <= (unsigned char)hi) m = true;
					r += 3;
				} else {
					if (lo == s[si]) m = true;
					r++;
				}
			}
			if (m == neg) return false;
			pi = q + 1;
			si++;
			continue;
		}
		if (c == '\\' && pi + 1 < p.size()) {
			if (p[pi + 1] != s[si]) return false;
			pi += 2;
			si++;
			continue;
		}
		if (c != s[si]) return false;
		pi++;
		si++;
	}
	return si == s.size();
}
inline bool hasGlob(const std::string& f) {
	for (size_t i = 0; i < f.size(); i++) {
		if (f[i] == '\\') {
			i++;
			continue;
		}
		if (f[i] == '*' || f[i] == '?' || f[i] == '[') return true;
	}
	return false;
}
inline std::string unescapeGlob(const std::string& f) {
	std::string r;
	for (size_t i = 0; i < f.size(); i++) {
		if (f[i] == '\\' && i + 1 < f.size()) i++;
		r += f[i];
	}
	return r;
}

// ---------------------------------------------------------------- lexer

inline size_t matchClose(const std::string& s, size_t i, int depth);
inline size_t matchBrace(const std::string& s, size_t i);
inline size_t skipSQ(const std::string& s, size_t i) {
	size_t k = s.find('\'', i);
	if (k == std::string::npos) throw ParseError{"unterminated '"};
	return k;
}
inline size_t skipBQ(const std::string& s, size_t i) {
	while (i < s.size()) {
		if (s[i] == '\\') {
			i += 2;
			continue;
		}
		if (s[i] == '`') return i;
		i++;
	}
	throw ParseError{"unterminated `"};
}
// i at '$'; returns index of the last character of the construct.
inline size_t skipDollar(const std::string& s, size_t i) {
	if (i + 1 < s.size()) {
		char n = s[i + 1];
		if (n == '(') {
			if (i + 2 < s.size() && s[i + 2] == '(') return matchClose(s, i + 3, 2);
			return matchClose(s, i + 2, 1);
		}
		if (n == '{') return matchBrace(s, i + 2);
	}
	return i;
}
inline size_t skipDQ(const std::string& s, size_t i) {
	while (i < s.size()) {
		char c = s[i];
		if (c == '\\') {
			i += 2;
			continue;
		}
		if (c == '"') return i;
		if (c == '`') {
			i = skipBQ(s, i + 1) + 1;
			continue;
		}
		if (c == '$') {
			i = skipDollar(s, i) + 1;
			continue;
		}
		i++;
	}
	throw ParseError{"unterminated \""};
}
inline size_t matchClose(const std::string& s, size_t i, int depth) {
	while (i < s.size()) {
		char c = s[i];
		if (c == '\\') {
			i += 2;
			continue;
		}
		if (c == '\'') {
			i = skipSQ(s, i + 1) + 1;
			continue;
		}
		if (c == '"') {
			i = skipDQ(s, i + 1) + 1;
			continue;
		}
		if (c == '`') {
			i = skipBQ(s, i + 1) + 1;
			continue;
		}
		if (c == '$') {
			size_t k = skipDollar(s, i);
			if (k != i) {
				i = k + 1;
				continue;
			}
		}
		if (c == '(') depth++;
		else if (c == ')') {
			if (--depth == 0) return i;
		}
		i++;
	}
	throw ParseError{"unterminated ("};
}
inline size_t matchBrace(const std::string& s, size_t i) {
	int depth = 1;
	while (i < s.size()) {
		char c = s[i];
		if (c == '\\') {
			i += 2;
			continue;
		}
		if (c == '"') {
			i = skipDQ(s, i + 1) + 1;
			continue;
		}
		if (c == '$') {
			size_t k = skipDollar(s, i);
			if (k != i) {
				i = k + 1;
				continue;
			}
		}
		if (c == '{') depth++;
		else if (c == '}') {
			if (--depth == 0) return i;
		}
		i++;
	}
	throw ParseError{"unterminated ${"};
}

enum TokType { TK_WORD, TK_OP, TK_NL, TK_EOF, TK_IONUM };
struct Tok {
	TokType t = TK_WORD;
	std::string s;
	bool quoted = false;
	std::string here;
	bool hereQuoted = false;
};
inline std::string unquoteRaw(const std::string& raw) {
	std::string r;
	for (size_t i = 0; i < raw.size(); i++) {
		char c = raw[i];
		if (c == '\'' || c == '"') continue;
		if (c == '\\' && i + 1 < raw.size()) c = raw[++i];
		r += c;
	}
	return r;
}
inline std::vector<Tok> tokenize(const std::string& src) {
	std::vector<Tok> out;
	std::vector<std::pair<size_t, bool>> pending;
	bool expectHere = false, hereStrip = false;
	size_t i = 0, n = src.size();
	auto mk = [](TokType t, const std::string& s) {
		Tok k;
		k.t = t;
		k.s = s;
		return k;
	};
	auto readHeredocs = [&]() {
		for (auto& pd : pending) {
			Tok& t = out[pd.first];
			std::string delim = unquoteRaw(t.s);
			t.hereQuoted = t.s.find_first_of("'\"\\") != std::string::npos;
			std::string body;
			while (i < n) {
				size_t e = src.find('\n', i);
				std::string line = src.substr(i, e == std::string::npos ? std::string::npos : e - i);
				i = e == std::string::npos ? n : e + 1;
				if (pd.second) {
					size_t k = 0;
					while (k < line.size() && line[k] == '\t') k++;
					line = line.substr(k);
				}
				if (line == delim) break;
				body += line;
				body += '\n';
			}
			t.here = body;
		}
		pending.clear();
	};
	static const char* ops[] = {"<<-", "&>>", "&&", "||", ";;", ";&", "<<", ">>", "&>", ">&", "<&", ">|", "<>", "<", ">", "|", ";", "&", "(", ")"};
	while (i < n) {
		char c = src[i];
		if (c == ' ' || c == '\t' || c == '\r') {
			i++;
			continue;
		}
		if (c == '\\' && i + 1 < n && src[i + 1] == '\n') {
			i += 2;
			continue;
		}
		if (c == '#') {
			while (i < n && src[i] != '\n') i++;
			continue;
		}
		if (c == '\n') {
			out.push_back(mk(TK_NL, "\n"));
			i++;
			readHeredocs();
			continue;
		}
		bool matched = false;
		for (auto op : ops) {
			size_t L = strlen(op);
			if (src.compare(i, L, op) == 0) {
				out.push_back(mk(TK_OP, op));
				i += L;
				matched = true;
				if (!strcmp(op, "<<") || !strcmp(op, "<<-")) {
					expectHere = true;
					hereStrip = op[2] == '-';
				}
				break;
			}
		}
		if (matched) continue;
		size_t st = i;
		bool q = false;
		while (i < n) {
			char d = src[i];
			if (d == ' ' || d == '\t' || d == '\n' || d == ';' || d == '&' || d == '|' || d == '<' || d == '>' || d == '(' || d == ')')
				break;
			if (d == '\\') {
				q = true;
				i += 2;
				continue;
			}
			if (d == '\'') {
				q = true;
				i = skipSQ(src, i + 1) + 1;
				continue;
			}
			if (d == '"') {
				q = true;
				i = skipDQ(src, i + 1) + 1;
				continue;
			}
			if (d == '`') {
				i = skipBQ(src, i + 1) + 1;
				continue;
			}
			if (d == '$') {
				i = skipDollar(src, i) + 1;
				continue;
			}
			i++;
		}
		if (i > n) i = n;
		Tok t = mk(TK_WORD, src.substr(st, i - st));
		t.quoted = q;
		if (!q && i < n && (src[i] == '<' || src[i] == '>') && allDigits(t.s)) t.t = TK_IONUM;
		out.push_back(t);
		if (expectHere && t.t == TK_WORD) {
			pending.push_back({out.size() - 1, hereStrip});
			expectHere = false;
		}
	}
	if (!pending.empty()) readHeredocs();
	out.push_back(mk(TK_EOF, ""));
	return out;
}

// ---------------------------------------------------------------- parser

struct Redir {
	int fd = 1;
	std::string op;
	std::string target;
	bool isHere = false;
	bool hereQuoted = false;
	std::string body;
};
enum NodeKind { NK_SIMPLE, NK_PIPE, NK_ANDOR, NK_LIST, NK_SUB, NK_GROUP, NK_IF, NK_FOR, NK_WHILE, NK_UNTIL, NK_CASE, NK_FUNC, NK_DBRACKET };
struct Node;
using NodeP = std::shared_ptr<Node>;
struct CaseItem {
	std::vector<std::string> pats;
	NodeP body;
};
struct Node {
	NodeKind k = NK_SIMPLE;
	std::vector<std::string> words;
	std::vector<Redir> redirs;
	std::vector<NodeP> kids;
	std::vector<int> ops;
	std::string name;
	bool hasIn = false;
	bool bang = false;
	bool hasElse = false;
	std::vector<CaseItem> cases;
};
inline NodeP mkNode(NodeKind k) {
	auto n = std::make_shared<Node>();
	n->k = k;
	return n;
}
inline bool isFuncName(const std::string& s) {
	if (s.empty() || isdigit((unsigned char)s[0])) return false;
	for (char c : s)
		if (!(isalnum((unsigned char)c) || c == '_' || c == '-' || c == '.' || c == ':')) return false;
	return true;
}

class Parser {
	std::vector<Tok> t;
	size_t p = 0;

public:
	explicit Parser(std::vector<Tok> v) : t(std::move(v)) {}
	const Tok& cur() { return t[p]; }
	const Tok& at(size_t k) { return t[minSz(p + k, t.size() - 1)]; }
	bool isWord(const char* w) { return cur().t == TK_WORD && !cur().quoted && cur().s == w; }
	bool isOp(const char* o) { return cur().t == TK_OP && cur().s == o; }
	void skipNL() {
		while (cur().t == TK_NL) p++;
	}
	void expectWord(const char* w) {
		if (!isWord(w)) throw ParseError{std::string("expected '") + w + "' near '" + cur().s + "'"};
		p++;
	}
	bool atStop() {
		const Tok& c = cur();
		if (c.t == TK_EOF) return true;
		if (c.t == TK_OP && (c.s == ")" || c.s == ";;" || c.s == ";&")) return true;
		if (c.t == TK_WORD && !c.quoted) {
			static const char* s[] = {"then", "elif", "else", "fi", "do", "done", "esac", "}"};
			for (auto w : s)
				if (c.s == w) return true;
		}
		return false;
	}
	NodeP parseProgram() {
		auto n = parseList();
		if (cur().t != TK_EOF) throw ParseError{"syntax error near unexpected token '" + cur().s + "'"};
		return n;
	}
	NodeP parseList() {
		auto n = mkNode(NK_LIST);
		skipNL();
		while (!atStop()) {
			n->kids.push_back(parseAndOr());
			if (isOp(";") || isOp("&") || cur().t == TK_NL) {
				p++;
				skipNL();
			} else
				break;
		}
		return n;
	}
	NodeP parseAndOr() {
		auto n = mkNode(NK_ANDOR);
		n->kids.push_back(parsePipeline());
		while (isOp("&&") || isOp("||")) {
			n->ops.push_back(cur().s == "&&" ? 0 : 1);
			p++;
			skipNL();
			n->kids.push_back(parsePipeline());
		}
		return n;
	}
	NodeP parsePipeline() {
		auto n = mkNode(NK_PIPE);
		if (isWord("!")) {
			n->bang = true;
			p++;
		}
		n->kids.push_back(parseCommand());
		while (isOp("|")) {
			p++;
			skipNL();
			n->kids.push_back(parseCommand());
		}
		return n;
	}
	bool isRedirOp() {
		if (cur().t != TK_OP) return false;
		static const char* r[] = {"<", ">", ">>", "<<", "<<-", ">&", "<&", "&>", "&>>", ">|", "<>"};
		for (auto o : r)
			if (cur().s == o) return true;
		return false;
	}
	Redir parseRedir() {
		Redir r;
		int fd = -2;
		if (cur().t == TK_IONUM) {
			fd = atoi(cur().s.c_str());
			p++;
		}
		r.op = cur().s;
		p++;
		if (cur().t != TK_WORD && cur().t != TK_IONUM) throw ParseError{"expected redirection target after '" + r.op + "'"};
		r.target = cur().s;
		if (r.op == "<<" || r.op == "<<-") {
			r.isHere = true;
			r.body = cur().here;
			r.hereQuoted = cur().hereQuoted;
		}
		p++;
		if (fd == -2) {
			fd = r.op[0] == '<' ? 0 : 1;
			if (r.op == "&>" || r.op == "&>>") fd = -1;
		}
		r.fd = fd;
		return r;
	}
	void parseRedirs(Node& n) {
		while (cur().t == TK_IONUM || isRedirOp()) n.redirs.push_back(parseRedir());
	}
	NodeP parseCommand() {
		NodeP n;
		if (isOp("(")) {
			p++;
			n = mkNode(NK_SUB);
			n->kids.push_back(parseList());
			if (!isOp(")")) throw ParseError{"expected ')'"};
			p++;
		} else if (isWord("{")) {
			p++;
			n = mkNode(NK_GROUP);
			n->kids.push_back(parseList());
			expectWord("}");
		} else if (isWord("if")) {
			p++;
			n = mkNode(NK_IF);
			n->kids.push_back(parseList());
			expectWord("then");
			n->kids.push_back(parseList());
			while (isWord("elif")) {
				p++;
				n->kids.push_back(parseList());
				expectWord("then");
				n->kids.push_back(parseList());
			}
			if (isWord("else")) {
				p++;
				n->hasElse = true;
				n->kids.push_back(parseList());
			}
			expectWord("fi");
		} else if (isWord("for")) {
			p++;
			n = mkNode(NK_FOR);
			if (cur().t != TK_WORD) throw ParseError{"expected name after 'for'"};
			n->name = cur().s;
			p++;
			skipNL();
			if (isWord("in")) {
				p++;
				n->hasIn = true;
				while (cur().t == TK_WORD || cur().t == TK_IONUM) {
					n->words.push_back(cur().s);
					p++;
				}
			}
			if (isOp(";")) p++;
			skipNL();
			expectWord("do");
			n->kids.push_back(parseList());
			expectWord("done");
		} else if (isWord("while") || isWord("until")) {
			bool u = cur().s == "until";
			p++;
			n = mkNode(u ? NK_UNTIL : NK_WHILE);
			n->kids.push_back(parseList());
			expectWord("do");
			n->kids.push_back(parseList());
			expectWord("done");
		} else if (isWord("case")) {
			p++;
			n = mkNode(NK_CASE);
			if (cur().t != TK_WORD) throw ParseError{"expected word after 'case'"};
			n->words.push_back(cur().s);
			p++;
			skipNL();
			expectWord("in");
			skipNL();
			while (!isWord("esac")) {
				if (cur().t == TK_EOF) throw ParseError{"expected 'esac'"};
				CaseItem it;
				if (isOp("(")) p++;
				while (true) {
					if (cur().t != TK_WORD && cur().t != TK_IONUM) throw ParseError{"bad case pattern near '" + cur().s + "'"};
					it.pats.push_back(cur().s);
					p++;
					if (isOp("|")) {
						p++;
						continue;
					}
					break;
				}
				if (!isOp(")")) throw ParseError{"expected ')' in case pattern"};
				p++;
				it.body = parseList();
				n->cases.push_back(it);
				if (isOp(";;") || isOp(";&")) p++;
				skipNL();
			}
			p++;
		} else if (isWord("function") && at(1).t == TK_WORD) {
			p++;
			std::string name = cur().s;
			p++;
			if (isOp("(")) {
				p++;
				if (!isOp(")")) throw ParseError{"expected ')'"};
				p++;
			}
			skipNL();
			n = mkNode(NK_FUNC);
			n->name = name;
			n->kids.push_back(parseCommand());
			return n;
		} else if (cur().t == TK_WORD && !cur().quoted && isFuncName(cur().s) && at(1).t == TK_OP && at(1).s == "(" &&
			at(2).t == TK_OP && at(2).s == ")") {
			std::string name = cur().s;
			p += 3;
			skipNL();
			n = mkNode(NK_FUNC);
			n->name = name;
			n->kids.push_back(parseCommand());
			return n;
		} else {
			return parseSimple();
		}
		parseRedirs(*n);
		return n;
	}
	NodeP parseSimple() {
		auto n = mkNode(NK_SIMPLE);
		if (isWord("[[")) {
			n->k = NK_DBRACKET;
			p++;
			while (true) {
				if (cur().t == TK_EOF || cur().t == TK_NL) throw ParseError{"expected ']]'"};
				if (cur().t == TK_WORD && !cur().quoted && cur().s == "]]") {
					p++;
					break;
				}
				n->words.push_back(cur().s);
				p++;
			}
			parseRedirs(*n);
			return n;
		}
		while (true) {
			if (cur().t == TK_IONUM || isRedirOp())
				n->redirs.push_back(parseRedir());
			else if (cur().t == TK_WORD) {
				n->words.push_back(cur().s);
				p++;
			} else
				break;
		}
		if (n->words.empty() && n->redirs.empty()) throw ParseError{"syntax error near unexpected token '" + cur().s + "'"};
		return n;
	}
};
inline NodeP parseScript(const std::string& src) { return Parser(tokenize(src)).parseProgram(); }

// ---------------------------------------------------------------- shell

struct Var {
	std::string val;
	bool exported = false;
	bool readonly = false;
};
struct Opts {
	bool errexit = false, nounset = false, xtrace = false, noglob = false, noexec = false, pipefail = false;
};
struct State {
	std::map<std::string, Var> vars;
	std::map<std::string, NodeP> funcs;
	std::vector<std::string> pos;
	std::string arg0 = "sh";
	Opts o;
	bool hasExitTrap = false;
	std::string exitTrap;
};

struct Scope {
	std::vector<HANDLE> handles;
	std::vector<std::thread> threads;
	Scope() = default;
	Scope(const Scope&) = delete;
	Scope& operator=(const Scope&) = delete;
	void release() {
		handles.clear();
		for (auto& t : threads) t.detach();
		threads.clear();
	}
	~Scope() {
		for (auto h : handles) CloseHandle(h);
		for (auto& t : threads)
			if (t.joinable()) t.join();
	}
};
inline HANDLE feedString(const std::string& data, std::vector<std::thread>& threads) {
	HANDLE r = nullptr, w = nullptr;
	SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, FALSE};
	if (!CreatePipe(&r, &w, &sa, 0)) return nullptr;
	threads.emplace_back([w, data] {
		size_t off = 0;
		while (off < data.size()) {
			DWORD n = 0;
			if (!WriteFile(w, data.data() + off, (DWORD)minSz(data.size() - off, 65536), &n, nullptr) || n == 0) break;
			off += n;
		}
		CloseHandle(w);
	});
	return r;
}
inline std::string bsEscapes(const std::string& s, bool& stop, bool octalNeedsZero) {
	std::string out;
	for (size_t i = 0; i < s.size(); i++) {
		char c = s[i];
		if (c != '\\' || i + 1 >= s.size()) {
			out += c;
			continue;
		}
		char d = s[++i];
		switch (d) {
		case 'a': out += '\a'; break;
		case 'b': out += '\b'; break;
		case 'c': stop = true; return out;
		case 'e': out += '\x1b'; break;
		case 'f': out += '\f'; break;
		case 'n': out += '\n'; break;
		case 'r': out += '\r'; break;
		case 't': out += '\t'; break;
		case 'v': out += '\v'; break;
		case '\\': out += '\\'; break;
		case 'x': {
			int v = 0, k = 0;
			while (k < 2 && i + 1 < s.size() && isxdigit((unsigned char)s[i + 1])) {
				char h = s[++i];
				v = v * 16 + (isdigit((unsigned char)h) ? h - '0' : (tolower(h) - 'a' + 10));
				k++;
			}
			out += (char)v;
			break;
		}
		default:
			if (d >= '0' && d <= '7') {
				int v = 0, k = 0;
				size_t j = i;
				if (octalNeedsZero && d != '0') {
					out += '\\';
					out += d;
					break;
				}
				if (octalNeedsZero) j = i + 1;
				else v = d - '0', k = 1;
				i = j - (octalNeedsZero ? 1 : 0);
				while (k < 3 && i + 1 < s.size() && s[i + 1] >= '0' && s[i + 1] <= '7') v = v * 8 + (s[++i] - '0'), k++;
				out += (char)v;
			} else {
				out += '\\';
				out += d;
			}
		}
	}
	return out;
}
inline std::string breToEre(const std::string& p) {
	std::string r;
	for (size_t i = 0; i < p.size(); i++) {
		char c = p[i];
		if (c == '\\' && i + 1 < p.size()) {
			char d = p[++i];
			if (strchr("(){}|+?", d)) r += d;
			else {
				r += '\\';
				r += d;
			}
		} else if (strchr("(){}|+?", c)) {
			r += '\\';
			r += c;
		} else
			r += c;
	}
	return r;
}

class Shell {
public:
	State st;
	int lastStatus = 0;
	int condDepth = 0;
	int loopDepth = 0;
	int substStatus = 0;
	int funcDepth = 0;
	std::vector<std::map<std::string, std::optional<Var>>> localStack;

	Shell() {
		for (auto& kv : processEnv()) {
			std::string name = toUtf8(kv.first);
			if (lowerA(name) == "path") name = "PATH";
			Var v;
			v.val = toUtf8(kv.second);
			v.exported = true;
			st.vars[name] = v;
		}
		Var m;
		m.val = "1";
		m.exported = true;
		st.vars["BOUND_LOWBOX_POSIX_SH"] = m;
		if (!st.vars.count("IFS")) st.vars["IFS"].val = " \t\n";
		st.vars["PWD"].val = cwdPosix();
		st.vars["PWD"].exported = true;
	}

	struct CondGuard {
		Shell* s;
		bool on;
		CondGuard(Shell* sh, bool b) : s(sh), on(b) {
			if (on) s->condDepth++;
		}
		~CondGuard() {
			if (on) s->condDepth--;
		}
	};
	struct TempAssign {
		Shell* sh;
		std::vector<std::pair<std::string, std::optional<Var>>> saved;
		TempAssign(Shell* s, const std::vector<std::pair<std::string, std::string>>& as) : sh(s) {
			for (auto& a : as) {
				auto it = sh->st.vars.find(a.first);
				saved.push_back({a.first, it == sh->st.vars.end() ? std::optional<Var>() : std::optional<Var>(it->second)});
				Var& v = sh->st.vars[a.first];
				v.val = a.second;
				v.exported = true;
			}
		}
		~TempAssign() {
			for (auto it = saved.rbegin(); it != saved.rend(); ++it) {
				if (it->second) sh->st.vars[it->first] = *it->second;
				else sh->st.vars.erase(it->first);
			}
		}
	};

	// ------------------------------------------------------------ vars
	void errMsg(const Io& io, const std::string& m) { writeAll(io.err, "sh: " + m + "\n"); }
	std::string var(const std::string& n) {
		auto it = st.vars.find(n);
		return it == st.vars.end() ? std::string() : it->second.val;
	}
	bool setVar(const std::string& n, const std::string& v, const Io& io) {
		auto it = st.vars.find(n);
		if (it != st.vars.end() && it->second.readonly) {
			errMsg(io, n + ": readonly variable");
			return false;
		}
		st.vars[n].val = v;
		return true;
	}
	std::string home() {
		std::string h = var("HOME");
		if (h.empty()) h = var("USERPROFILE");
		for (auto& c : h)
			if (c == '\\') c = '/';
		return h;
	}
	bool getParam(const std::string& n, std::string& out) {
		out.clear();
		if (n == "?") return out = std::to_string(lastStatus), true;
		if (n == "$") return out = std::to_string(GetCurrentProcessId()), true;
		if (n == "#") return out = std::to_string(st.pos.size()), true;
		if (n == "!") return true;
		if (n == "-") {
			if (st.o.errexit) out += 'e';
			if (st.o.nounset) out += 'u';
			if (st.o.xtrace) out += 'x';
			if (st.o.noglob) out += 'f';
			return true;
		}
		if (n == "@" || n == "*") {
			for (size_t i = 0; i < st.pos.size(); i++) out += (i ? " " : "") + st.pos[i];
			return !st.pos.empty();
		}
		if (allDigits(n)) {
			size_t k = (size_t)atoi(n.c_str());
			if (k == 0) return out = st.arg0, true;
			if (k <= st.pos.size()) return out = st.pos[k - 1], true;
			return false;
		}
		auto it = st.vars.find(n);
		if (it == st.vars.end()) return false;
		out = it->second.val;
		return true;
	}
	void nounsetCheck(const std::string& n, const Io& io) {
		if (st.o.nounset) {
			errMsg(io, n + ": parameter not set");
			throw ExitEx{1};
		}
	}
	std::wstring pathVar() { return toWide(var("PATH")); }
	std::wstring pathExt() { return toWide(var("PATHEXT")); }
	std::wstring buildEnv() {
		EnvList env;
		for (auto& kv : st.vars)
			if (kv.second.exported) env.push_back({toWide(kv.first), toWide(kv.second.val)});
		return envBlock(env);
	}

	// ------------------------------------------------------------ expansion
	struct FB {
		std::vector<std::string> fields;
		std::string cur;
		bool has = false;
		bool split = false;
		bool pat = false;
		bool atEmpty = false;
		void lit(const std::string& s, bool quoted) {
			if (pat && quoted) {
				for (char c : s) {
					if (c == '*' || c == '?' || c == '[' || c == ']' || c == '\\') cur += '\\';
					cur += c;
				}
			} else
				cur += s;
			if (quoted || !s.empty()) has = true;
		}
		void exp(const std::string& s, bool quoted) {
			if (quoted) return lit(s, true);
			if (!split) {
				for (char c : s) {
					if (pat && c == '\\') cur += '\\';
					cur += c;
				}
				if (!s.empty()) has = true;
				return;
			}
			for (char c : s) {
				if (c == ' ' || c == '\t' || c == '\n') {
					if (has) fields.push_back(cur);
					cur.clear();
					has = false;
				} else {
					if (pat && c == '\\') cur += '\\';
					cur += c;
					has = true;
				}
			}
		}
		void brk() {
			fields.push_back(cur);
			cur.clear();
			has = true;
		}
		void finish() {
			if (has) fields.push_back(cur);
			cur.clear();
			has = false;
		}
	};

	void expandInto(const std::string& raw, FB& fb, bool startDq, bool heredoc, Io& io) {
		bool dq = startDq;
		size_t i = 0, n = raw.size();
		size_t openLen = 0, openFields = 0;
		bool savedHas = false;
		if (!dq && n > 0 && raw[0] == '~' && (n == 1 || raw[1] == '/')) {
			fb.lit(home(), true);
			i = 1;
		}
		while (i < n) {
			char c = raw[i];
			if (c == '\\') {
				if (i + 1 >= n) {
					fb.lit("\\", dq);
					i++;
					continue;
				}
				char d = raw[i + 1];
				if (d == '\n') {
					i += 2;
					continue;
				}
				if (dq) {
					if (d == '$' || d == '`' || d == '\\' || (d == '"' && !heredoc)) {
						fb.lit(std::string(1, d), true);
						i += 2;
					} else {
						fb.lit("\\", true);
						i++;
					}
					continue;
				}
				fb.lit(std::string(1, d), true);
				i += 2;
				continue;
			}
			if (c == '\'' && !dq) {
				size_t k = skipSQ(raw, i + 1);
				fb.lit(raw.substr(i + 1, k - i - 1), true);
				fb.has = true;
				i = k + 1;
				continue;
			}
			if (c == '"' && !heredoc) {
				if (!dq) {
					dq = true;
					savedHas = fb.has;
					openLen = fb.cur.size();
					openFields = fb.fields.size();
					fb.atEmpty = false;
				} else {
					dq = false;
					if (fb.atEmpty && fb.cur.size() == openLen && fb.fields.size() == openFields) fb.has = savedHas;
					else fb.has = true;
					fb.atEmpty = false;
				}
				i++;
				continue;
			}
			if (c == '`') {
				size_t k = skipBQ(raw, i + 1);
				std::string inner;
				for (size_t j = i + 1; j < k; j++) {
					if (raw[j] == '\\' && j + 1 < k && strchr("$`\\", raw[j + 1])) j++;
					inner += raw[j];
				}
				fb.exp(cmdSubst(inner, io), dq);
				i = k + 1;
				continue;
			}
			if (c == '$') {
				i = expandDollar(raw, i, fb, dq, io);
				continue;
			}
			fb.lit(std::string(1, c), dq);
			i++;
		}
	}
	void expandAt(bool at, FB& fb, bool dq) {
		auto& P = st.pos;
		if (dq && at) {
			if (P.empty()) {
				fb.atEmpty = true;
				return;
			}
			fb.lit(P[0], true);
			for (size_t j = 1; j < P.size(); j++) {
				fb.brk();
				fb.lit(P[j], true);
			}
			return;
		}
		std::string joined;
		for (size_t j = 0; j < P.size(); j++) joined += (j ? " " : "") + P[j];
		if (dq || !fb.split) {
			fb.exp(joined, dq);
			return;
		}
		for (size_t j = 0; j < P.size(); j++) {
			if (j > 0 && fb.has) {
				fb.fields.push_back(fb.cur);
				fb.cur.clear();
				fb.has = false;
			}
			fb.exp(P[j], false);
		}
	}
	size_t expandDollar(const std::string& raw, size_t i, FB& fb, bool dq, Io& io) {
		size_t n = raw.size();
		if (i + 1 >= n) {
			fb.lit("$", dq);
			return i + 1;
		}
		char d = raw[i + 1];
		if (d == '(') {
			if (i + 2 < n && raw[i + 2] == '(') {
				size_t k = matchClose(raw, i + 3, 2);
				std::string expr = raw.substr(i + 3, k - 1 - (i + 3));
				fb.exp(std::to_string(arith(expr, io)), dq);
				return k + 1;
			}
			size_t k = matchClose(raw, i + 2, 1);
			fb.exp(cmdSubst(raw.substr(i + 2, k - i - 2), io), dq);
			return k + 1;
		}
		if (d == '{') {
			size_t k = matchBrace(raw, i + 2);
			braceExpand(raw.substr(i + 2, k - i - 2), fb, dq, io);
			return k + 1;
		}
		if (d == '@' || d == '*') {
			expandAt(d == '@', fb, dq);
			return i + 2;
		}
		if (strchr("?#$!-0123456789", d)) {
			std::string nm(1, d), v;
			if (!getParam(nm, v)) nounsetCheck(nm, io);
			fb.exp(v, dq);
			return i + 2;
		}
		if (isNameStart(d)) {
			size_t k = i + 1;
			while (k < n && isNameChar(raw[k])) k++;
			std::string nm = raw.substr(i + 1, k - i - 1), v;
			if (!getParam(nm, v)) nounsetCheck(nm, io);
			fb.exp(v, dq);
			return k;
		}
		fb.lit("$", dq);
		return i + 1;
	}
	static std::string trimPattern(const std::string& v, const std::string& pat, bool prefix, bool longest) {
		size_t L = v.size();
		if (prefix) {
			if (longest) {
				for (size_t k = L + 1; k-- > 0;)
					if (globMatch(pat, v.substr(0, k))) return v.substr(k);
			} else
				for (size_t k = 0; k <= L; k++)
					if (globMatch(pat, v.substr(0, k))) return v.substr(k);
		} else {
			if (longest) {
				for (size_t k = 0; k <= L; k++)
					if (globMatch(pat, v.substr(k))) return v.substr(0, k);
			} else
				for (size_t k = L + 1; k-- > 0;)
					if (globMatch(pat, v.substr(k))) return v.substr(0, k);
		}
		return v;
	}
	void braceExpand(const std::string& body, FB& fb, bool dq, Io& io) {
		if (body.size() > 1 && body[0] == '#') {
			std::string nm = body.substr(1);
			if (isName(nm) || allDigits(nm) || nm == "@" || nm == "*" || nm == "#" || nm == "?") {
				std::string v;
				if (nm == "@" || nm == "*") v = std::to_string(st.pos.size());
				else {
					if (!getParam(nm, v)) nounsetCheck(nm, io);
					v = std::to_string(toWide(v).size());
				}
				fb.exp(v, dq);
				return;
			}
		}
		size_t k = 0;
		if (k < body.size() && isNameStart(body[k])) {
			while (k < body.size() && isNameChar(body[k])) k++;
		} else if (k < body.size() && isdigit((unsigned char)body[k])) {
			while (k < body.size() && isdigit((unsigned char)body[k])) k++;
		} else if (k < body.size() && strchr("@*#?$!-", body[k]))
			k = 1;
		std::string nm = body.substr(0, k), rest = body.substr(k);
		if (nm.empty()) {
			errMsg(io, "${" + body + "}: bad substitution");
			throw ExitEx{1};
		}
		if ((nm == "@" || nm == "*") && rest.empty()) return expandAt(nm == "@", fb, dq);
		std::string v;
		bool set = getParam(nm, v);
		if (rest.empty()) {
			if (!set) nounsetCheck(nm, io);
			fb.exp(v, dq);
			return;
		}
		bool colon = rest[0] == ':';
		size_t q = colon ? 1 : 0;
		if (q < rest.size() && strchr("-=+?", rest[q])) {
			char op = rest[q];
			std::string w = rest.substr(q + 1);
			bool useVal = colon ? (set && !v.empty()) : set;
			auto sub = [&]() { return expandStr(w, io, dq); };
			if (op == '-') return fb.exp(useVal ? v : sub(), dq);
			if (op == '=') {
				if (useVal) return fb.exp(v, dq);
				std::string nv = sub();
				setVar(nm, nv, io);
				return fb.exp(nv, dq);
			}
			if (op == '+') {
				if (useVal) fb.exp(sub(), dq);
				return;
			}
			if (useVal) return fb.exp(v, dq);
			std::string m = sub();
			if (m.empty()) m = "parameter null or not set";
			errMsg(io, nm + ": " + m);
			throw ExitEx{1};
		}
		if (!colon && (rest[0] == '#' || rest[0] == '%')) {
			bool longest = rest.size() > 1 && rest[1] == rest[0];
			std::string pat = expandPattern(rest.substr(longest ? 2 : 1), io);
			if (!set) nounsetCheck(nm, io);
			fb.exp(trimPattern(v, pat, rest[0] == '#', longest), dq);
			return;
		}
		if (colon) {
			std::string spec = rest.substr(1);
			size_t c2 = spec.find(':');
			long long off = arith(spec.substr(0, c2), io);
			long long len = c2 == std::string::npos ? (long long)v.size() : arith(spec.substr(c2 + 1), io);
			if (off < 0) off += (long long)v.size();
			if (off < 0) off = 0;
			if (off > (long long)v.size()) off = (long long)v.size();
			if (len < 0) len = (long long)v.size() - off + len;
			if (len < 0) len = 0;
			fb.exp(v.substr((size_t)off, (size_t)len), dq);
			return;
		}
		errMsg(io, "${" + body + "}: bad substitution");
		throw ExitEx{1};
	}
	std::string expandStr(const std::string& raw, Io& io, bool dq = false) {
		FB fb;
		expandInto(raw, fb, dq, false, io);
		return fb.cur;
	}
	std::string expandPattern(const std::string& raw, Io& io) {
		FB fb;
		fb.pat = true;
		expandInto(raw, fb, false, false, io);
		return fb.cur;
	}
	std::string expandHeredoc(const std::string& body, Io& io) {
		FB fb;
		expandInto(body, fb, true, true, io);
		return fb.cur;
	}
	std::vector<std::string> globPath(const std::string& pat) {
		std::vector<std::string> res;
		size_t sl = pat.find_last_of('/');
		std::string dirPat = sl == std::string::npos ? "" : pat.substr(0, sl + 1);
		std::string basePat = sl == std::string::npos ? pat : pat.substr(sl + 1);
		if (hasGlob(dirPat) || basePat.empty()) return res;
		std::string dir = unescapeGlob(dirPat);
		std::wstring wdir = dir.empty() ? L"." : mapPath(dir);
		WIN32_FIND_DATAW fd;
		HANDLE h = FindFirstFileW((wdir + L"\\*").c_str(), &fd);
		if (h == INVALID_HANDLE_VALUE) return res;
		do {
			std::string nm = toUtf8(fd.cFileName);
			if (nm == "." || nm == "..") continue;
			if (nm[0] == '.' && basePat[0] != '.') continue;
			if (globMatch(basePat, nm)) res.push_back(dir + nm);
		} while (FindNextFileW(h, &fd));
		FindClose(h);
		std::sort(res.begin(), res.end());
		return res;
	}
	std::vector<std::string> expandFields(const std::string& raw, Io& io) {
		FB fb;
		fb.split = true;
		fb.pat = true;
		expandInto(raw, fb, false, false, io);
		fb.finish();
		std::vector<std::string> out;
		for (auto& f : fb.fields) {
			if (!st.o.noglob && hasGlob(f)) {
				auto m = globPath(f);
				if (!m.empty()) {
					out.insert(out.end(), m.begin(), m.end());
					continue;
				}
			}
			out.push_back(unescapeGlob(f));
		}
		return out;
	}

	// ------------------------------------------------------------ arithmetic
	[[noreturn]] void arithErr(Io& io, const std::string& e) {
		errMsg(io, "arithmetic syntax error: " + e);
		throw ExitEx{1};
	}
	long long arith(const std::string& expr, Io& io) {
		FB fb;
		expandInto(expr, fb, true, true, io);
		std::string e = fb.cur;
		size_t p = 0;
		aWs(e, p);
		if (p >= e.size()) return 0;
		long long v = aAssign(e, p, io);
		aWs(e, p);
		if (p < e.size()) arithErr(io, e);
		return v;
	}
	static void aWs(const std::string& e, size_t& p) {
		while (p < e.size() && isspace((unsigned char)e[p])) p++;
	}
	static bool aEat(const std::string& e, size_t& p, const char* op) {
		aWs(e, p);
		size_t L = strlen(op);
		if (e.compare(p, L, op) != 0) return false;
		p += L;
		return true;
	}
	static bool aPeek(const std::string& e, size_t p, const char* op, const char* notFollow = nullptr) {
		while (p < e.size() && isspace((unsigned char)e[p])) p++;
		size_t L = strlen(op);
		if (e.compare(p, L, op) != 0) return false;
		if (notFollow && p + L < e.size() && strchr(notFollow, e[p + L])) return false;
		return true;
	}
	long long numOf(const std::string& s) {
		std::string t = s;
		while (!t.empty() && isspace((unsigned char)t.back())) t.pop_back();
		if (t.empty()) return 0;
		return strtoll(t.c_str(), nullptr, 0);
	}
	long long aAssign(const std::string& e, size_t& p, Io& io) {
		size_t save = p;
		aWs(e, p);
		if (p < e.size() && isNameStart(e[p])) {
			size_t k = p;
			while (k < e.size() && isNameChar(e[k])) k++;
			std::string nm = e.substr(p, k - p);
			size_t q = k;
			while (q < e.size() && isspace((unsigned char)e[q])) q++;
			static const char* aops[] = {"+=", "-=", "*=", "/=", "%=", "="};
			for (auto op : aops) {
				size_t L = strlen(op);
				if (e.compare(q, L, op) == 0 && !(L == 1 && q + 1 < e.size() && e[q + 1] == '=')) {
					p = q + L;
					long long r = aAssign(e, p, io);
					long long cur = numOf(var(nm));
					long long v = r;
					if (op[0] == '+') v = cur + r;
					else if (op[0] == '-' && L == 2) v = cur - r;
					else if (op[0] == '*') v = cur * r;
					else if (op[0] == '/' || op[0] == '%') {
						if (r == 0) arithErr(io, "division by zero");
						v = op[0] == '/' ? cur / r : cur % r;
					}
					setVar(nm, std::to_string(v), io);
					return v;
				}
			}
		}
		p = save;
		return aTernary(e, p, io);
	}
	long long aTernary(const std::string& e, size_t& p, Io& io) {
		long long c = aBin(e, p, io, 0);
		if (aEat(e, p, "?")) {
			long long a = aAssign(e, p, io);
			if (!aEat(e, p, ":")) arithErr(io, e);
			long long b = aAssign(e, p, io);
			return c ? a : b;
		}
		return c;
	}
	long long aBin(const std::string& e, size_t& p, Io& io, int lvl) {
		struct OpDef {
			const char* op;
			const char* nf;
		};
		static const std::vector<std::vector<OpDef>> levels = {
			{{"||", nullptr}},
			{{"&&", nullptr}},
			{{"|", "|="}},
			{{"^", "="}},
			{{"&", "&="}},
			{{"==", nullptr}, {"!=", nullptr}},
			{{"<=", nullptr}, {">=", nullptr}, {"<", "<="}, {">", ">="}},
			{{"<<", nullptr}, {">>", nullptr}},
			{{"+", "+="}, {"-", "-="}},
			{{"*", "="}, {"/", "="}, {"%", "="}},
		};
		if (lvl >= (int)levels.size()) return aUnary(e, p, io);
		long long l = aBin(e, p, io, lvl + 1);
		while (true) {
			const char* hit = nullptr;
			for (auto& od : levels[(size_t)lvl])
				if (aPeek(e, p, od.op, od.nf)) {
					hit = od.op;
					break;
				}
			if (!hit) return l;
			aEat(e, p, hit);
			long long r = aBin(e, p, io, lvl + 1);
			std::string o = hit;
			if (o == "||") l = (l || r);
			else if (o == "&&") l = (l && r);
			else if (o == "|") l |= r;
			else if (o == "^") l ^= r;
			else if (o == "&") l &= r;
			else if (o == "==") l = l == r;
			else if (o == "!=") l = l != r;
			else if (o == "<=") l = l <= r;
			else if (o == ">=") l = l >= r;
			else if (o == "<") l = l < r;
			else if (o == ">") l = l > r;
			else if (o == "<<") l <<= r;
			else if (o == ">>") l >>= r;
			else if (o == "+") l += r;
			else if (o == "-") l -= r;
			else if (o == "*") l *= r;
			else {
				if (r == 0) arithErr(io, "division by zero");
				l = o == "/" ? l / r : l % r;
			}
		}
	}
	long long aUnary(const std::string& e, size_t& p, Io& io) {
		aWs(e, p);
		if (e.compare(p, 2, "++") == 0 || e.compare(p, 2, "--") == 0) {
			bool inc = e[p] == '+';
			p += 2;
			aWs(e, p);
			size_t k = p;
			while (k < e.size() && isNameChar(e[k])) k++;
			std::string nm = e.substr(p, k - p);
			p = k;
			long long v = numOf(var(nm)) + (inc ? 1 : -1);
			setVar(nm, std::to_string(v), io);
			return v;
		}
		if (aEat(e, p, "!")) return !aUnary(e, p, io);
		if (aEat(e, p, "~")) return ~aUnary(e, p, io);
		if (aEat(e, p, "-")) return -aUnary(e, p, io);
		if (aEat(e, p, "+")) return aUnary(e, p, io);
		return aPrimary(e, p, io);
	}
	long long aPrimary(const std::string& e, size_t& p, Io& io) {
		aWs(e, p);
		if (aEat(e, p, "(")) {
			long long v = aAssign(e, p, io);
			if (!aEat(e, p, ")")) arithErr(io, e);
			return v;
		}
		if (p < e.size() && isdigit((unsigned char)e[p])) {
			char* end = nullptr;
			long long v = strtoll(e.c_str() + p, &end, 0);
			p = (size_t)(end - e.c_str());
			return v;
		}
		if (p < e.size() && isNameStart(e[p])) {
			size_t k = p;
			while (k < e.size() && isNameChar(e[k])) k++;
			std::string nm = e.substr(p, k - p);
			p = k;
			std::string vs;
			if (!getParam(nm, vs)) nounsetCheck(nm, io);
			long long v = numOf(vs);
			if (e.compare(p, 2, "++") == 0 || e.compare(p, 2, "--") == 0) {
				setVar(nm, std::to_string(v + (e[p] == '+' ? 1 : -1)), io);
				p += 2;
			}
			return v;
		}
		arithErr(io, e);
	}

	// ------------------------------------------------------------ execution helpers
	int subshell(const std::function<int()>& fn) {
		State saved = st;
		auto savedLocals = localStack;
		int savedLoop = loopDepth, savedFunc = funcDepth;
		std::wstring cwd = cwdW();
		int r = 0;
		try {
			r = fn();
		} catch (ExitEx& e) {
			r = e.code;
		} catch (ReturnEx& e) {
			r = e.code;
		} catch (BreakEx&) {
		} catch (ContinueEx&) {
		}
		st = std::move(saved);
		localStack = std::move(savedLocals);
		loopDepth = savedLoop;
		funcDepth = savedFunc;
		SetCurrentDirectoryW(cwd.c_str());
		return r;
	}
	int captureRun(const Io& io, std::string& out, const std::function<int(Io&)>& fn) {
		HANDLE r = nullptr, w = nullptr;
		SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, FALSE};
		if (!CreatePipe(&r, &w, &sa, 0)) return 1;
		std::thread th([&out, r] {
			char buf[8192];
			DWORD n;
			while (ReadFile(r, buf, sizeof buf, &n, nullptr) && n > 0) out.append(buf, n);
		});
		Io x = io;
		x.out = w;
		int s = 0;
		try {
			s = fn(x);
		} catch (...) {
			CloseHandle(w);
			th.join();
			CloseHandle(r);
			throw;
		}
		CloseHandle(w);
		th.join();
		CloseHandle(r);
		return s;
	}
	std::string cmdSubst(const std::string& src, Io& io) {
		NodeP prog;
		try {
			prog = parseScript(src);
		} catch (ParseError& e) {
			errMsg(io, e.msg);
			lastStatus = substStatus = 2;
			return "";
		}
		std::string out;
		int s = captureRun(io, out, [&](Io& x) { return subshell([&] { return exec(prog.get(), x); }); });
		lastStatus = substStatus = s;
		std::string r;
		for (size_t i = 0; i < out.size(); i++)
			if (!(out[i] == '\r' && i + 1 < out.size() && out[i + 1] == '\n')) r += out[i];
		while (!r.empty() && (r.back() == '\n' || r.back() == '\r')) r.pop_back();
		return r;
	}
	static void setFd(Io& io, int fd, HANDLE h) {
		if (fd == 0) io.in = h;
		else if (fd == 1) io.out = h;
		else if (fd == 2) io.err = h;
	}
	static HANDLE getFd(const Io& io, int fd) { return fd == 0 ? io.in : fd == 1 ? io.out : fd == 2 ? io.err : nullptr; }
	HANDLE openPath(const std::string& tgt, bool write, bool append) {
		std::wstring p = mapPath(tgt);
		SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, FALSE};
		DWORD share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
		if (ieqW(p, L"NUL"))
			return CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, share, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
		if (!write) return CreateFileW(p.c_str(), GENERIC_READ, share, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
		if (append)
			return CreateFileW(p.c_str(), FILE_APPEND_DATA | SYNCHRONIZE, share, &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
		return CreateFileW(p.c_str(), GENERIC_WRITE, share, &sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
	}
	bool applyRedirs(const std::vector<Redir>& rs, Io& io, Scope& sc) {
		for (auto& r : rs) {
			if (r.isHere) {
				std::string body = r.hereQuoted ? r.body : expandHeredoc(r.body, io);
				HANDLE h = feedString(body, sc.threads);
				if (!h) return false;
				sc.handles.push_back(h);
				setFd(io, r.fd, h);
				continue;
			}
			std::string tgt = expandStr(r.target, io);
			if (r.op == ">&" || r.op == "<&") {
				if (allDigits(tgt)) {
					setFd(io, r.fd, getFd(io, atoi(tgt.c_str())));
					continue;
				}
				if (tgt == "-") {
					HANDLE h = openPath("/dev/null", true, false);
					sc.handles.push_back(h);
					setFd(io, r.fd, h);
					continue;
				}
			}
			if (tgt == "/dev/stdout" || tgt == "/dev/stderr" || tgt == "/dev/stdin") {
				HANDLE src = tgt == "/dev/stderr" ? io.err : tgt == "/dev/stdout" ? io.out : io.in;
				if (r.fd == -1) io.out = io.err = src;
				else setFd(io, r.fd, src);
				continue;
			}
			HANDLE h;
			if (r.op == "<" || r.op == "<>" || r.op == "<&") h = openPath(tgt, false, false);
			else h = openPath(tgt, true, r.op == ">>" || r.op == "&>>");
			if (!validH(h)) {
				errMsg(io, tgt + ": cannot open (error " + std::to_string(GetLastError()) + ")");
				return false;
			}
			sc.handles.push_back(h);
			if (r.fd == -1 || (r.op == ">&" && r.fd == 1)) io.out = io.err = h;
			else setFd(io, r.fd, h);
		}
		return true;
	}

	// ------------------------------------------------------------ exec
	int exec(Node* n, Io& io) {
		if (!n) return 0;
		if (!n->redirs.empty() && n->k != NK_SIMPLE && n->k != NK_DBRACKET) {
			Io x = io;
			Scope sc;
			if (!applyRedirs(n->redirs, x, sc)) return lastStatus = 1;
			return execInner(n, x);
		}
		return execInner(n, io);
	}
	int runLoopBody(Node* body, Io& io, int& last, bool& brk) {
		try {
			last = exec(body, io);
		} catch (BreakEx& b) {
			if (b.n > 1) throw BreakEx{b.n - 1};
			brk = true;
		} catch (ContinueEx& c) {
			if (c.n > 1) throw ContinueEx{c.n - 1};
		}
		return last;
	}
	int execInner(Node* n, Io& io) {
		switch (n->k) {
		case NK_LIST: {
			int s = 0;
			for (auto& k : n->kids) s = exec(k.get(), io);
			return s;
		}
		case NK_ANDOR: {
			size_t N = n->kids.size();
			int s;
			{
				CondGuard g(this, N > 1);
				s = exec(n->kids[0].get(), io);
			}
			for (size_t i = 1; i < N; i++) {
				int op = n->ops[i - 1];
				if ((op == 0 && s == 0) || (op == 1 && s != 0)) {
					CondGuard g(this, i < N - 1);
					s = exec(n->kids[i].get(), io);
				}
			}
			return lastStatus = s;
		}
		case NK_PIPE: return execPipe(n, io);
		case NK_SUB: return lastStatus = subshell([&] { return exec(n->kids[0].get(), io); });
		case NK_GROUP: return exec(n->kids[0].get(), io);
		case NK_IF: {
			size_t K = n->kids.size();
			size_t pairs = n->hasElse ? (K - 1) / 2 : K / 2;
			for (size_t j = 0; j < pairs; j++) {
				int c;
				{
					CondGuard g(this, true);
					c = exec(n->kids[2 * j].get(), io);
				}
				if (c == 0) return lastStatus = exec(n->kids[2 * j + 1].get(), io);
			}
			if (n->hasElse) return lastStatus = exec(n->kids.back().get(), io);
			return lastStatus = 0;
		}
		case NK_WHILE:
		case NK_UNTIL: {
			int last = 0;
			loopDepth++;
			struct D {
				int& d;
				~D() { d--; }
			} dd{loopDepth};
			while (true) {
				int c;
				{
					CondGuard g(this, true);
					c = exec(n->kids[0].get(), io);
				}
				if (n->k == NK_WHILE ? c != 0 : c == 0) break;
				bool brk = false;
				runLoopBody(n->kids[1].get(), io, last, brk);
				if (brk) break;
			}
			return lastStatus = last;
		}
		case NK_FOR: {
			std::vector<std::string> items;
			if (n->hasIn) {
				for (auto& w : n->words) {
					auto f = expandFields(w, io);
					items.insert(items.end(), f.begin(), f.end());
				}
			} else
				items = st.pos;
			int last = 0;
			loopDepth++;
			struct D {
				int& d;
				~D() { d--; }
			} dd{loopDepth};
			for (auto& it : items) {
				if (!setVar(n->name, it, io)) return lastStatus = 1;
				bool brk = false;
				runLoopBody(n->kids[0].get(), io, last, brk);
				if (brk) break;
			}
			return lastStatus = last;
		}
		case NK_CASE: {
			std::string w = expandStr(n->words[0], io);
			for (auto& it : n->cases)
				for (auto& p : it.pats)
					if (globMatch(expandPattern(p, io), w)) return lastStatus = it.body ? exec(it.body.get(), io) : 0;
			return lastStatus = 0;
		}
		case NK_FUNC: st.funcs[n->name] = n->kids[0]; return lastStatus = 0;
		case NK_DBRACKET: {
			std::vector<std::string> args;
			for (size_t i = 0; i < n->words.size(); i++) {
				const std::string& w = n->words[i];
				if (w == "&&") args.push_back("-a");
				else if (w == "||") args.push_back("-o");
				else if (i > 0 && (args.back() == "==" || args.back() == "=" || args.back() == "!="))
					args.push_back(expandPattern(w, io));
				else
					args.push_back(expandStr(w, io));
			}
			return lastStatus = testCmd(args, true, io);
		}
		case NK_SIMPLE: return execSimple(n, io);
		}
		return 0;
	}
	int execPipe(Node* n, Io& io) {
		int s = 0;
		if (n->kids.size() == 1) {
			CondGuard g(this, n->bang);
			s = exec(n->kids[0].get(), io);
		} else {
			CondGuard g(this, n->bang);
			std::string data;
			int fail = 0;
			for (size_t i = 0; i < n->kids.size(); i++) {
				bool last = i + 1 == n->kids.size();
				Io x = io;
				Scope sc;
				if (i > 0) {
					HANDLE h = feedString(data, sc.threads);
					sc.handles.push_back(h);
					x.in = h;
				}
				Node* kid = n->kids[i].get();
				auto run = [&](Io& y) { return subshell([&] { return exec(kid, y); }); };
				std::string out;
				int r = last ? run(x) : captureRun(x, out, run);
				data.swap(out);
				if (r != 0) fail = r;
				s = r;
			}
			if (st.o.pipefail && fail) s = fail;
		}
		if (n->bang) s = s == 0 ? 1 : 0;
		lastStatus = s;
		if (!n->bang && s != 0 && condDepth == 0 && st.o.errexit) throw ExitEx{s};
		return s;
	}
	int execSimple(Node* n, Io& io) {
		substStatus = 0;
		std::vector<std::pair<std::string, std::string>> assigns;
		size_t wi = 0;
		for (; wi < n->words.size(); wi++) {
			const auto& w = n->words[wi];
			size_t eq = w.find('=');
			if (eq == std::string::npos || eq == 0 || !isName(w.substr(0, eq))) break;
			assigns.push_back({w.substr(0, eq), expandStr(w.substr(eq + 1), io)});
		}
		std::vector<std::string> argv;
		for (; wi < n->words.size(); wi++) {
			auto f = expandFields(n->words[wi], io);
			argv.insert(argv.end(), f.begin(), f.end());
		}
		if (argv.empty()) {
			if (st.o.xtrace && !assigns.empty()) {
				std::string t = "+";
				for (auto& a : assigns) t += " " + a.first + "=" + a.second;
				writeAll(io.err, t + "\n");
			}
			for (auto& a : assigns)
				if (!setVar(a.first, a.second, io)) return lastStatus = 1;
			Io x = io;
			Scope sc;
			if (!applyRedirs(n->redirs, x, sc)) return lastStatus = 1;
			return lastStatus = substStatus;
		}
		if (argv[0] == "exec" && argv.size() == 1) {
			Scope sc;
			if (!applyRedirs(n->redirs, io, sc)) return lastStatus = 1;
			sc.release();
			return lastStatus = 0;
		}
		Io x = io;
		Scope sc;
		if (!applyRedirs(n->redirs, x, sc)) return lastStatus = 1;
		if (st.o.xtrace) {
			std::string t = "+";
			for (auto& a : argv) t += " " + a;
			writeAll(x.err, t + "\n");
		}
		return lastStatus = runCommand(argv, assigns, x, false);
	}
	int runCommand(const std::vector<std::string>& argv, const std::vector<std::pair<std::string, std::string>>& assigns, Io& io,
		bool skipFunctions) {
		TempAssign ta(this, assigns);
		if (!skipFunctions) {
			auto f = st.funcs.find(argv[0]);
			if (f != st.funcs.end()) return callFunction(f->second, argv, io);
		}
		int r = 0;
		if (runBuiltin(argv, io, r)) return r;
		return runExternal(argv, io);
	}
	int callFunction(NodeP body, const std::vector<std::string>& argv, Io& io) {
		auto savedPos = st.pos;
		st.pos.assign(argv.begin() + 1, argv.end());
		localStack.emplace_back();
		int savedLoop = loopDepth;
		loopDepth = 0;
		funcDepth++;
		auto restore = [&] {
			auto& L = localStack.back();
			for (auto& kv : L) {
				if (kv.second) st.vars[kv.first] = *kv.second;
				else st.vars.erase(kv.first);
			}
			localStack.pop_back();
			st.pos = savedPos;
			loopDepth = savedLoop;
			funcDepth--;
		};
		int r = 0;
		try {
			r = exec(body.get(), io);
		} catch (ReturnEx& e) {
			r = e.code;
		} catch (...) {
			restore();
			throw;
		}
		restore();
		return lastStatus = r;
	}
	int runSource(const std::string& src, Io& io) {
		NodeP prog;
		try {
			prog = parseScript(src);
		} catch (ParseError& e) {
			errMsg(io, e.msg);
			return 2;
		}
		funcDepth++;
		int r;
		try {
			r = exec(prog.get(), io);
		} catch (ReturnEx& e) {
			r = e.code;
		} catch (...) {
			funcDepth--;
			throw;
		}
		funcDepth--;
		return r;
	}

	// ------------------------------------------------------------ external commands
	static bool hasFallback(const std::string& b) {
		static const char* f[] = {"cat", "grep", "egrep", "fgrep", "sed", "tr", "wc", "head", "tail", "mkdir", "rm", "uname"};
		for (auto x : f)
			if (b == x) return true;
		return false;
	}
	static std::string fallbackName(const std::string& name) {
		std::string b = toUtf8(stemLower(toWide(name)));
		return hasFallback(b) ? b : "";
	}
	int runExternal(const std::vector<std::string>& argv, Io& io) {
		std::wstring wname = toWide(argv[0]);
		std::vector<std::wstring> cmd;
		bool cmdWrap = false;
		std::vector<std::wstring> rest;
		for (size_t i = 1; i < argv.size(); i++) rest.push_back(toWide(argv[i]));
		std::string fb = fallbackName(argv[0]);
		std::wstring stem = stemLower(wname);
		std::wstring pv = pathVar(), pe = pathExt();
		bool shellLike = (stem == L"sh" || stem == L"bash" || stem == L"env") &&
			(wname.find_first_of(L"\\/") == std::wstring::npos || startsWithW(wname, L"/bin/") || startsWithW(wname, L"/usr/bin/"));
		if (shellLike) {
			cmd = selfInvoke(stem == L"env" ? L"env" : L"sh");
		} else {
			std::wstring path = findExecutable(wname, pv, pe);
			if (path.empty()) {
				if (!fb.empty()) return runFallback(fb, argv, io);
				errMsg(io, argv[0] + ": command not found");
				return 127;
			}
			int ec = 0;
			std::string msg;
			std::vector<std::wstring> pre;
			if (!resolveLaunch(path, pv, pe, false, pre, cmdWrap, ec, msg)) {
				errMsg(io, argv[0] + ": " + msg);
				return ec;
			}
			cmd = pre;
			cmd.push_back(path);
		}
		cmd.insert(cmd.end(), rest.begin(), rest.end());
		std::wstring env = buildEnv();
		bool ok = false;
		DWORD code = spawnProc(cmd, cmdWrap, io, &env, ok);
		if (!ok) {
			if (!fb.empty()) return runFallback(fb, argv, io);
			errMsg(io, argv[0] + ": cannot execute (error " + std::to_string(code) + ")");
			return 126;
		}
		if (code == kDllInitFailed && !fb.empty()) return runFallback(fb, argv, io);
		return mapExit(code);
	}

	// ------------------------------------------------------------ builtins
	static bool isBuiltinName(const std::string& n) {
		static const char* b[] = {":", "true", "false", "echo", "printf", "test", "[", "cd", "pwd", "export", "unset", "local",
			"readonly", "set", "shift", "exit", "return", "exec", ".", "source", "command", "type", "which", "dirname",
			"basename", "read", "trap", "eval", "break", "continue", "hash", "umask", "wait", "builtin", "alias", "unalias"};
		for (auto x : b)
			if (n == x) return true;
		return false;
	}
	bool lookup(const std::string& n, std::string& desc, std::string& path) {
		if (st.funcs.count(n)) {
			desc = "function";
			return true;
		}
		if (isBuiltinName(n)) {
			desc = "builtin";
			return true;
		}
		std::wstring w = toWide(n), stem = stemLower(w);
		if (stem == L"sh" || stem == L"bash" || stem == L"env") {
			auto inv = selfInvoke(stem == L"env" ? L"env" : L"sh");
			if (inv.size() == 1) {
				desc = "file";
				path = posixify(inv[0]);
				return true;
			}
		}
		std::wstring p = findExecutable(w, pathVar(), pathExt());
		if (!p.empty()) {
			desc = "file";
			path = posixify(p);
			return true;
		}
		if (hasFallback(n)) {
			desc = "builtin";
			return true;
		}
		return false;
	}
	bool runBuiltin(const std::vector<std::string>& a, Io& io, int& r) {
		const std::string& c = a[0];
		size_t n = a.size();
		auto out = [&](const std::string& s) { writeAll(io.out, s); };
		if (c == ":" || c == "true" || c == "hash" || c == "umask" || c == "wait" || c == "alias" || c == "unalias") return r = 0, true;
		if (c == "false") return r = 1, true;
		if (c == "echo") {
			bool nl = true, esc = false;
			size_t i = 1;
			while (i < n && a[i].size() > 1 && a[i][0] == '-' && a[i].find_first_not_of("neE", 1) == std::string::npos) {
				for (char ch : a[i].substr(1)) {
					if (ch == 'n') nl = false;
					else if (ch == 'e') esc = true;
					else esc = false;
				}
				i++;
			}
			std::string s;
			bool stop = false;
			for (size_t j = i; j < n && !stop; j++) {
				if (j > i) s += ' ';
				s += esc ? bsEscapes(a[j], stop, true) : a[j];
			}
			if (nl && !stop) s += '\n';
			out(s);
			return r = 0, true;
		}
		if (c == "printf") return r = doPrintf(a, io), true;
		if (c == "test") return r = testCmd(std::vector<std::string>(a.begin() + 1, a.end()), false, io), true;
		if (c == "[") {
			if (a.back() != "]") {
				errMsg(io, "[: missing ']'");
				return r = 2, true;
			}
			return r = testCmd(std::vector<std::string>(a.begin() + 1, a.end() - 1), false, io), true;
		}
		if (c == "[[") {
			std::vector<std::string> v(a.begin() + 1, a.end());
			if (!v.empty() && v.back() == "]]") v.pop_back();
			return r = testCmd(v, true, io), true;
		}
		if (c == "cd") {
			std::string d = n > 1 ? a[1] : home();
			if (d == "-") {
				d = var("OLDPWD");
				out(d + "\n");
			}
			std::string old = cwdPosix();
			if (!SetCurrentDirectoryW(mapPath(d).c_str())) {
				errMsg(io, "cd: " + d + ": No such file or directory");
				return r = 1, true;
			}
			setVar("OLDPWD", old, io);
			setVar("PWD", cwdPosix(), io);
			return r = 0, true;
		}
		if (c == "pwd") return out(cwdPosix() + "\n"), r = 0, true;
		if (c == "export" || c == "readonly") {
			bool ro = c == "readonly";
			if (n == 1 || (n == 2 && a[1] == "-p")) {
				for (auto& kv : st.vars)
					if (ro ? kv.second.readonly : kv.second.exported) out(c + " " + kv.first + "=\"" + kv.second.val + "\"\n");
				return r = 0, true;
			}
			r = 0;
			for (size_t i = 1; i < n; i++) {
				if (a[i] == "-p" || a[i] == "--") continue;
				size_t eq = a[i].find('=');
				std::string nm = a[i].substr(0, eq);
				if (!isName(nm)) {
					errMsg(io, c + ": " + a[i] + ": not a valid identifier");
					r = 1;
					continue;
				}
				if (eq != std::string::npos && !setVar(nm, a[i].substr(eq + 1), io)) {
					r = 1;
					continue;
				}
				Var& v = st.vars[nm];
				if (ro) v.readonly = true;
				else v.exported = true;
			}
			return true;
		}
		if (c == "unset") {
			bool fn = false;
			r = 0;
			for (size_t i = 1; i < n; i++) {
				if (a[i] == "-f") {
					fn = true;
					continue;
				}
				if (a[i] == "-v") continue;
				if (fn) st.funcs.erase(a[i]);
				else {
					auto it = st.vars.find(a[i]);
					if (it != st.vars.end() && it->second.readonly) {
						errMsg(io, "unset: " + a[i] + ": readonly variable");
						r = 1;
					} else if (it != st.vars.end())
						st.vars.erase(it);
					else
						st.funcs.erase(a[i]);
				}
			}
			return true;
		}
		if (c == "local") {
			if (localStack.empty()) {
				errMsg(io, "local: can only be used in a function");
				return r = 1, true;
			}
			for (size_t i = 1; i < n; i++) {
				size_t eq = a[i].find('=');
				std::string nm = a[i].substr(0, eq);
				if (!isName(nm)) continue;
				auto& L = localStack.back();
				if (!L.count(nm)) {
					auto it = st.vars.find(nm);
					L[nm] = it == st.vars.end() ? std::optional<Var>() : std::optional<Var>(it->second);
				}
				Var& v = st.vars[nm];
				v.val = eq == std::string::npos ? std::string() : a[i].substr(eq + 1);
			}
			return r = 0, true;
		}
		if (c == "set") return r = doSet(a, io), true;
		if (c == "shift") {
			size_t k = n > 1 ? (size_t)atoi(a[1].c_str()) : 1;
			if (k > st.pos.size()) return r = 1, true;
			st.pos.erase(st.pos.begin(), st.pos.begin() + (long)k);
			return r = 0, true;
		}
		if (c == "exit") throw ExitEx{(n > 1 ? atoi(a[1].c_str()) : lastStatus) & 255};
		if (c == "return") throw ReturnEx{(n > 1 ? atoi(a[1].c_str()) : lastStatus) & 255};
		if (c == "break" || c == "continue") {
			int k = n > 1 ? atoi(a[1].c_str()) : 1;
			if (k < 1) k = 1;
			if (loopDepth == 0) return r = 0, true;
			if (k > loopDepth) k = loopDepth;
			if (c == "break") throw BreakEx{k};
			throw ContinueEx{k};
		}
		if (c == "exec") {
			std::vector<std::string> rest(a.begin() + 1, a.end());
			throw ExitEx{runCommand(rest, {}, io, true)};
		}
		if (c == "." || c == "source") {
			if (n < 2) {
				errMsg(io, c + ": filename argument required");
				return r = 2, true;
			}
			std::wstring p = mapPath(a[1]);
			if (a[1].find_first_of("/\\") == std::string::npos && !isFileW(p)) {
				for (auto& d : splitW(pathVar(), L';'))
					if (!d.empty() && isFileW(d + L"\\" + p)) {
						p = d + L"\\" + p;
						break;
					}
			}
			std::string src;
			if (!readFileW(p, src)) {
				errMsg(io, a[1] + ": No such file or directory");
				return r = 1, true;
			}
			normalizeScript(src);
			auto savedPos = st.pos;
			if (n > 2) st.pos.assign(a.begin() + 2, a.end());
			r = runSource(src, io);
			if (n > 2) st.pos = savedPos;
			return true;
		}
		if (c == "eval") {
			std::string s;
			for (size_t i = 1; i < n; i++) s += (i > 1 ? " " : "") + a[i];
			NodeP prog;
			try {
				prog = parseScript(s);
			} catch (ParseError& e) {
				errMsg(io, "eval: " + e.msg);
				return r = 2, true;
			}
			return r = exec(prog.get(), io), true;
		}
		if (c == "command" || c == "builtin") {
			size_t i = 1;
			bool v = false, V = false;
			while (i < n && a[i].size() > 1 && a[i][0] == '-') {
				if (a[i] == "-v") v = true;
				else if (a[i] == "-V") V = true;
				else if (a[i] == "--") {
					i++;
					break;
				}
				i++;
			}
			if (i >= n) return r = 0, true;
			if (v || V) {
				r = 0;
				for (; i < n; i++) {
					std::string desc, path;
					if (!lookup(a[i], desc, path)) {
						if (V) errMsg(io, "command: " + a[i] + ": not found");
						r = 1;
						continue;
					}
					if (V) out(a[i] + (desc == "file" ? " is " + path : " is a shell " + desc) + "\n");
					else out((desc == "file" ? path : a[i]) + "\n");
				}
				return true;
			}
			std::vector<std::string> rest(a.begin() + (long)i, a.end());
			return r = runCommand(rest, {}, io, true), true;
		}
		if (c == "type" || c == "which") {
			r = 0;
			for (size_t i = 1; i < n; i++) {
				if (a[i][0] == '-') continue;
				std::string desc, path;
				if (!lookup(a[i], desc, path) || (c == "which" && desc != "file")) {
					if (c == "type") errMsg(io, "type: " + a[i] + ": not found");
					r = 1;
					continue;
				}
				if (c == "which") out(path + "\n");
				else out(a[i] + (desc == "file" ? " is " + path : desc == "function" ? " is a function" : " is a shell builtin") + "\n");
			}
			return true;
		}
		if (c == "dirname") {
			if (n < 2) return r = 1, true;
			std::string p = a[1];
			while (p.size() > 1 && (p.back() == '/' || p.back() == '\\')) p.pop_back();
			size_t k = p.find_last_of("/\\");
			if (k == std::string::npos) p = ".";
			else {
				p = p.substr(0, k);
				while (p.size() > 1 && (p.back() == '/' || p.back() == '\\')) p.pop_back();
				if (p.empty()) p = "/";
				if (p.size() == 2 && p[1] == ':') p += "/";
			}
			return out(p + "\n"), r = 0, true;
		}
		if (c == "basename") {
			if (n < 2) return r = 1, true;
			std::string p = a[1];
			while (p.size() > 1 && (p.back() == '/' || p.back() == '\\')) p.pop_back();
			size_t k = p.find_last_of("/\\");
			if (k != std::string::npos && p.size() > 1) p = p.substr(k + 1);
			if (n > 2 && p.size() > a[2].size() && p.compare(p.size() - a[2].size(), a[2].size(), a[2]) == 0)
				p.resize(p.size() - a[2].size());
			return out(p + "\n"), r = 0, true;
		}
		if (c == "read") return r = doRead(a, io), true;
		if (c == "trap") {
			if (n == 1) {
				if (st.hasExitTrap) out("trap -- '" + st.exitTrap + "' EXIT\n");
				return r = 0, true;
			}
			std::string action = a[1];
			size_t i = 2;
			if (n == 2) {
				action = "-";
				i = 1;
			}
			for (; i < n; i++) {
				if (a[i] == "EXIT" || a[i] == "0") {
					if (action == "-") st.hasExitTrap = false, st.exitTrap.clear();
					else st.hasExitTrap = true, st.exitTrap = action;
				}
			}
			return r = 0, true;
		}
		return false;
	}
	int doSet(const std::vector<std::string>& a, Io& io) {
		size_t n = a.size();
		if (n == 1) {
			for (auto& kv : st.vars) writeAll(io.out, kv.first + "='" + kv.second.val + "'\n");
			return 0;
		}
		auto opt = [&](const std::string& name, bool on) {
			if (name == "errexit") st.o.errexit = on;
			else if (name == "nounset") st.o.nounset = on;
			else if (name == "xtrace") st.o.xtrace = on;
			else if (name == "noglob") st.o.noglob = on;
			else if (name == "pipefail") st.o.pipefail = on;
			else if (name == "noexec") st.o.noexec = on;
		};
		size_t i = 1;
		while (i < n) {
			const std::string& s = a[i];
			if (s == "--") {
				i++;
				st.pos.assign(a.begin() + (long)i, a.end());
				return 0;
			}
			if (s == "-o" || s == "+o") {
				if (i + 1 < n) {
					opt(a[i + 1], s[0] == '-');
					i += 2;
					continue;
				}
				writeAll(io.out, std::string("errexit ") + (st.o.errexit ? "on" : "off") + "\nnounset " + (st.o.nounset ? "on" : "off") +
					"\npipefail " + (st.o.pipefail ? "on" : "off") + "\n");
				return 0;
			}
			if ((s[0] == '-' || s[0] == '+') && s.size() > 1) {
				bool on = s[0] == '-';
				for (char ch : s.substr(1)) {
					if (ch == 'e') opt("errexit", on);
					else if (ch == 'u') opt("nounset", on);
					else if (ch == 'x') opt("xtrace", on);
					else if (ch == 'f') opt("noglob", on);
					else if (ch == 'n') opt("noexec", on);
				}
				i++;
				continue;
			}
			if (s == "-" || s == "+") {
				i++;
				break;
			}
			break;
		}
		if (i < n) st.pos.assign(a.begin() + (long)i, a.end());
		return 0;
	}
	int doRead(const std::vector<std::string>& a, Io& io) {
		bool raw = false;
		size_t i = 1, n = a.size();
		while (i < n && a[i].size() > 1 && a[i][0] == '-') {
			if (a[i] == "-r") raw = true;
			else if (a[i] == "-p" && i + 1 < n) writeAll(io.err, a[++i]);
			else if (a[i] == "--") {
				i++;
				break;
			}
			i++;
		}
		std::vector<std::string> names(a.begin() + (long)i, a.end());
		if (names.empty()) names.push_back("REPLY");
		std::string line;
		bool eof = true, got = false;
		char ch;
		DWORD rd;
		while (validH(io.in) && ReadFile(io.in, &ch, 1, &rd, nullptr) && rd == 1) {
			got = true;
			if (ch == '\n') {
				eof = false;
				break;
			}
			if (!raw && ch == '\\') {
				char c2;
				if (ReadFile(io.in, &c2, 1, &rd, nullptr) && rd == 1) {
					if (c2 == '\n') continue;
					line += c2;
				}
				continue;
			}
			line += ch;
		}
		if (!line.empty() && line.back() == '\r') line.pop_back();
		auto isWs = [](char x) { return x == ' ' || x == '\t'; };
		size_t p = 0;
		for (size_t k = 0; k < names.size(); k++) {
			while (p < line.size() && isWs(line[p])) p++;
			std::string v;
			if (k + 1 == names.size()) {
				v = line.substr(minSz(p, line.size()));
				while (!v.empty() && isWs(v.back())) v.pop_back();
				if (names.size() == 1 && names[0] == "REPLY" && n == i) v = line;
			} else {
				size_t q = p;
				while (q < line.size() && !isWs(line[q])) q++;
				v = line.substr(p, q - p);
				p = q;
			}
			setVar(names[k], v, io);
		}
		return (eof && (!got || line.empty())) ? 1 : (eof ? 1 : 0);
	}
	int doPrintf(const std::vector<std::string>& a, Io& io) {
		if (a.size() < 2) {
			errMsg(io, "printf: usage: printf format [arguments]");
			return 2;
		}
		const std::string& fmt = a[1];
		std::vector<std::string> args(a.begin() + 2, a.end());
		size_t ai = 0;
		std::string out;
		bool stop = false;
		auto num = [](const std::string& s) -> long long {
			if (s.size() >= 2 && (s[0] == '\'' || s[0] == '"')) return (unsigned char)s[1];
			return strtoll(s.c_str(), nullptr, 0);
		};
		auto fmtStr = [](const std::string& spec, const char* fmtc, auto v) {
			char buf[512];
			std::string f = spec + fmtc;
			int k = snprintf(buf, sizeof buf, f.c_str(), v);
			return std::string(buf, k < 0 ? 0 : minSz((size_t)k, sizeof buf - 1));
		};
		do {
			size_t consumedBefore = ai;
			for (size_t i = 0; i < fmt.size() && !stop; i++) {
				char c = fmt[i];
				if (c == '\\') {
					size_t j = i + 1;
					if (j < fmt.size() && fmt[j] >= '0' && fmt[j] <= '7') {
						int v = 0, k = 0;
						while (k < 3 && j < fmt.size() && fmt[j] >= '0' && fmt[j] <= '7') v = v * 8 + (fmt[j++] - '0'), k++;
						out += (char)v;
						i = j - 1;
						continue;
					}
					std::string esc = fmt.substr(i, 2);
					if (j < fmt.size() && fmt[j] == 'x') {
						size_t e = j + 1;
						while (e < fmt.size() && e < j + 3 && isxdigit((unsigned char)fmt[e])) e++;
						esc = fmt.substr(i, e - i);
					}
					out += bsEscapes(esc, stop, false);
					i += esc.size() - 1;
					continue;
				}
				if (c != '%') {
					out += c;
					continue;
				}
				if (i + 1 < fmt.size() && fmt[i + 1] == '%') {
					out += '%';
					i++;
					continue;
				}
				size_t j = i + 1;
				std::string spec = "%";
				while (j < fmt.size() && strchr("-+ #0", fmt[j])) spec += fmt[j++];
				while (j < fmt.size() && (isdigit((unsigned char)fmt[j]) || fmt[j] == '.' || fmt[j] == '*')) {
					if (fmt[j] == '*') spec += std::to_string(ai < args.size() ? num(args[ai++]) : 0);
					else spec += fmt[j];
					j++;
				}
				if (j >= fmt.size()) {
					out += spec;
					break;
				}
				char conv = fmt[j];
				i = j;
				std::string arg = ai < args.size() ? args[ai++] : "";
				switch (conv) {
				case 's': out += fmtStr(spec, "s", arg.c_str()); break;
				case 'b': {
					std::string e = bsEscapes(arg, stop, true);
					out += fmtStr(spec, "s", e.c_str());
					break;
				}
				case 'c':
					if (!arg.empty()) out += arg[0];
					break;
				case 'd':
				case 'i': out += fmtStr(spec, "lld", num(arg)); break;
				case 'u':
				case 'x':
				case 'X':
				case 'o': out += fmtStr(spec, (std::string("ll") + conv).c_str(), (unsigned long long)num(arg)); break;
				default: out += spec + conv;
				}
			}
			if (ai == consumedBefore) break;
		} while (ai < args.size() && !stop);
		writeAll(io.out, out);
		return 0;
	}

	// ------------------------------------------------------------ test
	struct TestErr {};
	int testCmd(const std::vector<std::string>& a, bool dbl, Io& io) {
		size_t p = 0;
		try {
			if (a.empty()) return 1;
			bool r = tOr(a, p, dbl);
			if (p != a.size()) {
				errMsg(io, "test: too many arguments");
				return 2;
			}
			return r ? 0 : 1;
		} catch (TestErr&) {
			errMsg(io, "test: syntax error");
			return 2;
		} catch (std::regex_error&) {
			errMsg(io, "test: invalid regex");
			return 2;
		}
	}
	bool tOr(const std::vector<std::string>& a, size_t& p, bool dbl) {
		bool l = tAnd(a, p, dbl);
		while (p < a.size() && a[p] == "-o") {
			p++;
			bool r = tAnd(a, p, dbl);
			l = l || r;
		}
		return l;
	}
	bool tAnd(const std::vector<std::string>& a, size_t& p, bool dbl) {
		bool l = tNot(a, p, dbl);
		while (p < a.size() && a[p] == "-a") {
			p++;
			bool r = tNot(a, p, dbl);
			l = l && r;
		}
		return l;
	}
	bool tNot(const std::vector<std::string>& a, size_t& p, bool dbl) {
		if (p < a.size() && a[p] == "!" && a.size() - p > 1) {
			p++;
			return !tNot(a, p, dbl);
		}
		return tPrim(a, p, dbl);
	}
	static bool isBinOp(const std::string& s) {
		static const char* b[] = {"=", "==", "!=", "<", ">", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", "=~", "-nt", "-ot"};
		for (auto x : b)
			if (s == x) return true;
		return false;
	}
	static bool isUnOp(const std::string& s) {
		static const char* u[] = {"-z", "-n", "-e", "-f", "-d", "-r", "-w", "-x", "-s", "-L", "-h", "-t", "-a", "-b", "-c", "-p", "-S"};
		for (auto x : u)
			if (s == x) return true;
		return false;
	}
	static long long tNum(const std::string& s) {
		std::string t = s;
		while (!t.empty() && isspace((unsigned char)t.front())) t.erase(t.begin());
		while (!t.empty() && isspace((unsigned char)t.back())) t.pop_back();
		if (t.empty()) throw TestErr{};
		char* end = nullptr;
		long long v = strtoll(t.c_str(), &end, 10);
		if (*end) throw TestErr{};
		return v;
	}
	bool tPrim(const std::vector<std::string>& a, size_t& p, bool dbl) {
		if (p >= a.size()) throw TestErr{};
		size_t rem = a.size() - p;
		if (rem >= 3 && isBinOp(a[p + 1])) {
			const std::string &l = a[p], &op = a[p + 1], &r = a[p + 2];
			p += 3;
			if (op == "=" || op == "==") return dbl ? globMatch(r, l) : l == r;
			if (op == "!=") return dbl ? !globMatch(r, l) : l != r;
			if (op == "<") return l < r;
			if (op == ">") return l > r;
			if (op == "=~") return std::regex_search(l, std::regex(r, std::regex::extended));
			if (op == "-nt" || op == "-ot") {
				WIN32_FILE_ATTRIBUTE_DATA fa{}, fb{};
				bool ha = GetFileAttributesExW(mapPath(l).c_str(), GetFileExInfoStandard, &fa) != 0;
				bool hb = GetFileAttributesExW(mapPath(r).c_str(), GetFileExInfoStandard, &fb) != 0;
				long cmp = (ha && hb) ? CompareFileTime(&fa.ftLastWriteTime, &fb.ftLastWriteTime) : (ha ? 1 : hb ? -1 : 0);
				return op == "-nt" ? cmp > 0 : cmp < 0;
			}
			long long x = tNum(l), y = tNum(r);
			if (op == "-eq") return x == y;
			if (op == "-ne") return x != y;
			if (op == "-lt") return x < y;
			if (op == "-le") return x <= y;
			if (op == "-gt") return x > y;
			return x >= y;
		}
		if (a[p] == "(" && rem >= 3) {
			p++;
			bool r = tOr(a, p, dbl);
			if (p >= a.size() || a[p] != ")") throw TestErr{};
			p++;
			return r;
		}
		if (rem >= 2 && isUnOp(a[p])) {
			const std::string op = a[p], arg = a[p + 1];
			p += 2;
			if (op == "-z") return arg.empty();
			if (op == "-n") return !arg.empty();
			if (op == "-t") {
				DWORD m;
				HANDLE h = GetStdHandle(arg == "0" ? STD_INPUT_HANDLE : arg == "2" ? STD_ERROR_HANDLE : STD_OUTPUT_HANDLE);
				return GetConsoleMode(h, &m) != 0;
			}
			WIN32_FILE_ATTRIBUTE_DATA fa{};
			std::wstring wp = mapPath(arg);
			if (arg.empty() || !GetFileAttributesExW(wp.c_str(), GetFileExInfoStandard, &fa)) return false;
			bool dir = (fa.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
			if (op == "-d") return dir;
			if (op == "-f") return !dir;
			if (op == "-w") return !(fa.dwFileAttributes & FILE_ATTRIBUTE_READONLY) || dir;
			if (op == "-s") return fa.nFileSizeLow != 0 || fa.nFileSizeHigh != 0;
			if (op == "-L" || op == "-h") return (fa.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
			if (op == "-b" || op == "-c" || op == "-p" || op == "-S") return false;
			return true;
		}
		return !a[p++].empty();
	}

	// ------------------------------------------------------------ fallbacks
	bool inputs(const std::vector<std::string>& files, Io& io, std::vector<std::pair<std::string, std::string>>& out) {
		bool ok = true;
		if (files.empty()) {
			out.push_back({"(standard input)", readAll(io.in)});
			return true;
		}
		for (auto& f : files) {
			if (f == "-") {
				out.push_back({"(standard input)", readAll(io.in)});
				continue;
			}
			std::string data;
			if (!readFileW(mapPath(f), data)) {
				errMsg(io, f + ": No such file or directory");
				ok = false;
				continue;
			}
			out.push_back({f, data});
		}
		return ok;
	}
	bool mkdirP(const std::wstring& path) {
		if (isDirW(path)) return true;
		std::wstring parent = dirOf(path);
		if (parent != path && !parent.empty() && parent != L"." && !(parent.size() == 2 && parent[1] == L':')) mkdirP(parent);
		return CreateDirectoryW(path.c_str(), nullptr) || GetLastError() == ERROR_ALREADY_EXISTS;
	}
	bool rmTree(const std::wstring& path) {
		WIN32_FIND_DATAW fd;
		HANDLE h = FindFirstFileW((path + L"\\*").c_str(), &fd);
		if (h != INVALID_HANDLE_VALUE) {
			do {
				std::wstring nm = fd.cFileName;
				if (nm == L"." || nm == L"..") continue;
				std::wstring c = path + L"\\" + nm;
				if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) rmTree(c);
				else {
					SetFileAttributesW(c.c_str(), FILE_ATTRIBUTE_NORMAL);
					DeleteFileW(c.c_str()) || RemoveDirectoryW(c.c_str());
				}
			} while (FindNextFileW(h, &fd));
			FindClose(h);
		}
		return RemoveDirectoryW(path.c_str()) != 0;
	}
	static std::string expandTrSet(const std::string& s) {
		std::string out;
		for (size_t i = 0; i < s.size(); i++) {
			if (s[i] == '[' && i + 1 < s.size() && s[i + 1] == ':') {
				size_t e = s.find(":]", i + 2);
				if (e != std::string::npos) {
					std::string cls = s.substr(i + 2, e - i - 2);
					for (int c = 0; c < 256; c++)
						if (classMatch(cls, (char)c)) out += (char)c;
					i = e + 1;
					continue;
				}
			}
			char c = s[i];
			if (c == '\\' && i + 1 < s.size()) {
				char d = s[++i];
				c = d == 'n' ? '\n' : d == 't' ? '\t' : d == 'r' ? '\r' : d;
			}
			if (i + 2 < s.size() && s[i + 1] == '-') {
				char hi = s[i + 2];
				for (int k = (unsigned char)c; k <= (unsigned char)hi; k++) out += (char)k;
				i += 2;
				continue;
			}
			out += c;
		}
		return out;
	}
	int runFallback(const std::string& name, const std::vector<std::string>& a, Io& io) {
		auto out = [&](const std::string& s) { writeAll(io.out, s); };
		size_t n = a.size();
		if (name == "cat") {
			std::vector<std::string> files;
			for (size_t i = 1; i < n; i++)
				if (a[i] == "-" || a[i][0] != '-') files.push_back(a[i]);
			std::vector<std::pair<std::string, std::string>> in;
			bool ok = inputs(files, io, in);
			for (auto& f : in) out(f.second);
			return ok ? 0 : 1;
		}
		if (name == "uname") {
			std::string flags;
			for (size_t i = 1; i < n; i++)
				if (a[i][0] == '-') flags += a[i].substr(1);
			if (flags.empty()) flags = "s";
			if (flags.find('a') != std::string::npos) flags = "snrmo";
			wchar_t host[256];
			DWORD hl = 256;
			if (!GetComputerNameW(host, &hl)) hl = 0;
			std::vector<std::string> parts;
			for (char f : std::string("snrvmo"))
				if (flags.find(f) != std::string::npos) {
					if (f == 's') parts.push_back("MINGW64_NT-10.0");
					else if (f == 'n') parts.push_back(toUtf8(std::wstring(host, hl)));
					else if (f == 'r') parts.push_back("3.4");
					else if (f == 'v') parts.push_back("bound-lowbox");
					else if (f == 'm') parts.push_back("x86_64");
					else if (f == 'o') parts.push_back("Msys");
				}
			std::string s;
			for (size_t i = 0; i < parts.size(); i++) s += (i ? " " : "") + parts[i];
			out(s + "\n");
			return 0;
		}
		if (name == "mkdir") {
			bool parents = false;
			int r = 0;
			for (size_t i = 1; i < n; i++) {
				if (a[i] == "-p") {
					parents = true;
					continue;
				}
				if (a[i][0] == '-') continue;
				std::wstring p = mapPath(a[i]);
				for (auto& ch : p)
					if (ch == L'/') ch = L'\\';
				bool ok = parents ? mkdirP(p) : CreateDirectoryW(p.c_str(), nullptr) != 0;
				if (!ok) {
					errMsg(io, "mkdir: cannot create directory '" + a[i] + "'");
					r = 1;
				}
			}
			return r;
		}
		if (name == "rm") {
			bool rec = false, force = false;
			int r = 0;
			bool opts = true;
			for (size_t i = 1; i < n; i++) {
				if (opts && a[i] == "--") {
					opts = false;
					continue;
				}
				if (opts && a[i].size() > 1 && a[i][0] == '-') {
					for (char ch : a[i].substr(1)) {
						if (ch == 'r' || ch == 'R') rec = true;
						if (ch == 'f') force = true;
					}
					continue;
				}
				std::wstring p = mapPath(a[i]);
				DWORD at;
				if (!attrsOf(p, at)) {
					if (!force) {
						errMsg(io, "rm: cannot remove '" + a[i] + "': No such file or directory");
						r = 1;
					}
					continue;
				}
				bool ok;
				if (at & FILE_ATTRIBUTE_DIRECTORY) {
					if (!rec) {
						errMsg(io, "rm: cannot remove '" + a[i] + "': Is a directory");
						r = 1;
						continue;
					}
					ok = rmTree(p);
				} else {
					SetFileAttributesW(p.c_str(), FILE_ATTRIBUTE_NORMAL);
					ok = DeleteFileW(p.c_str()) != 0;
				}
				if (!ok && !force) {
					errMsg(io, "rm: cannot remove '" + a[i] + "'");
					r = 1;
				}
			}
			return r;
		}
		if (name == "wc") {
			bool l = false, w = false, c = false;
			std::vector<std::string> files;
			for (size_t i = 1; i < n; i++) {
				if (a[i].size() > 1 && a[i][0] == '-') {
					for (char ch : a[i].substr(1)) {
						if (ch == 'l') l = true;
						if (ch == 'w') w = true;
						if (ch == 'c' || ch == 'm') c = true;
					}
				} else
					files.push_back(a[i]);
			}
			if (!l && !w && !c) l = w = c = true;
			std::vector<std::pair<std::string, std::string>> in;
			bool ok = inputs(files, io, in);
			for (auto& f : in) {
				long long nl = 0, nw = 0, nc = (long long)f.second.size();
				bool inw = false;
				for (char ch : f.second) {
					if (ch == '\n') nl++;
					if (isspace((unsigned char)ch)) inw = false;
					else if (!inw) inw = true, nw++;
				}
				std::string s;
				bool single = (l + w + c) == 1;
				auto add = [&](long long v) {
					char buf[32];
					snprintf(buf, sizeof buf, single && files.empty() ? "%lld" : "%7lld", v);
					s += (s.empty() ? "" : " ") + std::string(buf);
				};
				if (l) add(nl);
				if (w) add(nw);
				if (c) add(nc);
				if (!files.empty()) s += " " + f.first;
				out(s + "\n");
			}
			return ok ? 0 : 1;
		}
		if (name == "head" || name == "tail") {
			long long cnt = 10;
			bool fromStart = false;
			std::vector<std::string> files;
			for (size_t i = 1; i < n; i++) {
				std::string v;
				if (a[i] == "-n" && i + 1 < n) v = a[++i];
				else if (startsWith(a[i], "-n")) v = a[i].substr(2);
				else if (a[i].size() > 1 && a[i][0] == '-' && allDigits(a[i].substr(1))) v = a[i].substr(1);
				else if (a[i].size() > 1 && a[i][0] == '-') continue;
				else {
					files.push_back(a[i]);
					continue;
				}
				if (!v.empty() && v[0] == '+') fromStart = true, v = v.substr(1);
				cnt = atoll(v.c_str());
			}
			std::vector<std::pair<std::string, std::string>> in;
			bool ok = inputs(files, io, in);
			for (auto& f : in) {
				std::vector<std::string> lines;
				size_t i = 0;
				const std::string& d = f.second;
				while (i < d.size()) {
					size_t k = d.find('\n', i);
					size_t e = k == std::string::npos ? d.size() : k + 1;
					lines.push_back(d.substr(i, e - i));
					i = e;
				}
				size_t L = lines.size(), from = 0, to = L;
				if (name == "head") to = minSz(L, (size_t)(cnt < 0 ? 0 : cnt));
				else if (fromStart) from = minSz(L, (size_t)(cnt > 0 ? cnt - 1 : 0));
				else from = L > (size_t)cnt ? L - (size_t)cnt : 0;
				for (size_t k = from; k < to; k++) out(lines[k]);
			}
			return ok ? 0 : 1;
		}
		if (name == "tr") {
			bool del = false, sq = false;
			std::vector<std::string> sets;
			for (size_t i = 1; i < n; i++) {
				if (a[i].size() > 1 && a[i][0] == '-' && sets.empty()) {
					for (char ch : a[i].substr(1)) {
						if (ch == 'd') del = true;
						if (ch == 's') sq = true;
					}
				} else
					sets.push_back(expandTrSet(a[i]));
			}
			if (sets.empty()) {
				errMsg(io, "tr: missing operand");
				return 1;
			}
			std::string s1 = sets[0], s2 = sets.size() > 1 ? sets[1] : "";
			if (!del && !s2.empty() && s2.size() < s1.size()) s2.append(s1.size() - s2.size(), s2.back());
			std::string data = readAll(io.in), res;
			const std::string& sqset = (del || s2.empty()) ? s1 : s2;
			for (char ch : data) {
				size_t k = s1.find(ch);
				if (del) {
					if (k != std::string::npos) continue;
				} else if (k != std::string::npos && !s2.empty())
					ch = s2[k];
				if (sq && !res.empty() && res.back() == ch && sqset.find(ch) != std::string::npos) continue;
				res += ch;
			}
			out(res);
			return 0;
		}
		if (name == "grep" || name == "egrep" || name == "fgrep") return fbGrep(name, a, io);
		if (name == "sed") return fbSed(a, io);
		return 127;
	}
	int fbGrep(const std::string& name, const std::vector<std::string>& a, Io& io) {
		bool q = false, v = false, ic = false, cnt = false, num = false, lst = false, F = name == "fgrep", E = name == "egrep",
			 x = false, w = false, noName = false, withName = false, sil = false;
		std::vector<std::string> pats, files;
		bool opts = true;
		size_t n = a.size();
		for (size_t i = 1; i < n; i++) {
			const std::string& s = a[i];
			if (opts && s == "--") {
				opts = false;
				continue;
			}
			if (opts && s == "-e" && i + 1 < n) {
				pats.push_back(a[++i]);
				continue;
			}
			if (opts && s.size() > 1 && s[0] == '-' && !startsWith(s, "--")) {
				for (size_t k = 1; k < s.size(); k++) {
					char ch = s[k];
					if (ch == 'e') {
						pats.push_back(s.substr(k + 1));
						break;
					}
					if (ch == 'q') q = true;
					else if (ch == 'v') v = true;
					else if (ch == 'i') ic = true;
					else if (ch == 'c') cnt = true;
					else if (ch == 'n') num = true;
					else if (ch == 'l') lst = true;
					else if (ch == 'F') F = true;
					else if (ch == 'E') E = true;
					else if (ch == 'x') x = true;
					else if (ch == 'w') w = true;
					else if (ch == 'h') noName = true;
					else if (ch == 'H') withName = true;
					else if (ch == 's') sil = true;
				}
				continue;
			}
			if (opts && startsWith(s, "--")) {
				if (s == "--quiet" || s == "--silent") q = true;
				continue;
			}
			if (pats.empty()) pats.push_back(s);
			else files.push_back(s);
		}
		if (pats.empty()) {
			errMsg(io, "grep: no pattern");
			return 2;
		}
		std::vector<std::regex> res;
		try {
			for (auto& p : pats) {
				if (F) continue;
				std::string e = E ? p : breToEre(p);
				if (x) e = "^(?:" + e + ")$";
				if (w) e = "\\b(?:" + e + ")\\b";
				res.emplace_back(e, ic ? std::regex::ECMAScript | std::regex::icase : std::regex::ECMAScript);
			}
		} catch (std::regex_error&) {
			errMsg(io, "grep: invalid regular expression");
			return 2;
		}
		auto match = [&](const std::string& line) {
			if (F) {
				std::string l = ic ? lowerA(line) : line;
				for (auto& p : pats) {
					std::string pp = ic ? lowerA(p) : p;
					if (x ? l == pp : l.find(pp) != std::string::npos) return true;
				}
				return false;
			}
			for (auto& r : res)
				if (std::regex_search(line, r)) return true;
			return false;
		};
		std::vector<std::pair<std::string, std::string>> in;
		bool ok = inputs(files, io, in);
		if (!ok && sil) ok = true;
		bool any = false;
		bool showName = withName || (files.size() > 1 && !noName);
		std::string out;
		for (auto& f : in) {
			bool tn;
			auto lines = splitLines(f.second, tn);
			if (tn && !lines.empty() && lines.back().empty()) lines.pop_back();
			long long c = 0;
			for (size_t k = 0; k < lines.size(); k++) {
				if (match(lines[k]) == v) continue;
				any = true;
				c++;
				if (q) return 0;
				if (lst || cnt) continue;
				out += (showName ? f.first + ":" : "") + (num ? std::to_string(k + 1) + ":" : "") + lines[k] + "\n";
			}
			if (lst && c) out += f.first + "\n";
			if (cnt) out += (showName ? f.first + ":" : "") + std::to_string(c) + "\n";
		}
		writeAll(io.out, out);
		if (!ok) return 2;
		return any ? 0 : 1;
	}
	struct SedCmd {
		int addrKind = 0;  // 0 none, 1 line, 2 last, 3 regex
		long long line = 0;
		std::regex addrRe;
		char cmd = 0;
		std::regex re;
		std::string rep;
		bool global = false, print = false;
	};
	int fbSed(const std::vector<std::string>& a, Io& io) {
		bool quiet = false, ere = false, inplace = false;
		std::vector<std::string> scripts, files;
		size_t n = a.size();
		for (size_t i = 1; i < n; i++) {
			const std::string& s = a[i];
			if (s == "-n" || s == "--quiet" || s == "--silent") quiet = true;
			else if (s == "-E" || s == "-r") ere = true;
			else if (s == "-i" || startsWith(s, "-i")) inplace = true;
			else if (s == "-e" && i + 1 < n) scripts.push_back(a[++i]);
			else if (startsWith(s, "--expression=")) scripts.push_back(s.substr(13));
			else if (s.size() > 1 && s[0] == '-' && s.find_first_not_of("nEr", 1) == std::string::npos) {
				if (s.find('n') != std::string::npos) quiet = true;
				if (s.find_first_of("Er") != std::string::npos) ere = true;
			} else if (scripts.empty() && files.empty())
				scripts.push_back(s);
			else
				files.push_back(s);
		}
		std::vector<SedCmd> cmds;
		try {
			for (auto& script : scripts) {
				size_t i = 0;
				while (i < script.size()) {
					while (i < script.size() && (isspace((unsigned char)script[i]) || script[i] == ';')) i++;
					if (i >= script.size()) break;
					SedCmd c;
					auto readDelim = [&](char d) {
						std::string r;
						while (i < script.size() && script[i] != d) {
							if (script[i] == '\\' && i + 1 < script.size()) {
								if (script[i + 1] == d) {
									r += d;
									i += 2;
									continue;
								}
								r += script[i++];
							}
							r += script[i++];
						}
						i++;
						return r;
					};
					auto mkRe = [&](const std::string& p, bool icase) {
						std::string e = ere ? p : breToEre(p);
						return std::regex(e, icase ? std::regex::ECMAScript | std::regex::icase : std::regex::ECMAScript);
					};
					if (isdigit((unsigned char)script[i])) {
						c.addrKind = 1;
						while (i < script.size() && isdigit((unsigned char)script[i])) c.line = c.line * 10 + (script[i++] - '0');
					} else if (script[i] == '$') {
						c.addrKind = 2;
						i++;
					} else if (script[i] == '/') {
						i++;
						c.addrKind = 3;
						c.addrRe = mkRe(readDelim('/'), false);
					}
					while (i < script.size() && isspace((unsigned char)script[i])) i++;
					if (i >= script.size()) break;
					c.cmd = script[i++];
					if (c.cmd == 's') {
						char d = script[i++];
						std::string re = readDelim(d), rep = readDelim(d);
						bool icase = false;
						while (i < script.size() && script[i] != ';' && script[i] != '\n' && script[i] != '}') {
							char f = script[i++];
							if (f == 'g') c.global = true;
							else if (f == 'p') c.print = true;
							else if (f == 'I' || f == 'i') icase = true;
						}
						c.re = mkRe(re, icase);
						std::string fr;
						for (size_t k = 0; k < rep.size(); k++) {
							char ch = rep[k];
							if (ch == '\\' && k + 1 < rep.size()) {
								char d2 = rep[++k];
								if (isdigit((unsigned char)d2)) fr += std::string("$") + d2;
								else if (d2 == 'n') fr += '\n';
								else if (d2 == 't') fr += '\t';
								else if (d2 == '$') fr += "$$";
								else fr += d2;
							} else if (ch == '&')
								fr += "$&";
							else if (ch == '$')
								fr += "$$";
							else
								fr += ch;
						}
						c.rep = fr;
					}
					cmds.push_back(std::move(c));
				}
			}
		} catch (std::regex_error&) {
			errMsg(io, "sed: invalid regular expression");
			return 1;
		}
		auto process = [&](const std::string& data) {
			bool tn;
			auto lines = splitLines(data, tn);
			if (tn && !lines.empty() && lines.back().empty()) lines.pop_back();
			std::string res;
			for (size_t k = 0; k < lines.size(); k++) {
				std::string line = lines[k];
				bool last = k + 1 == lines.size(), deleted = false, quit = false;
				std::string nl = (last && !tn) ? "" : "\n";
				for (auto& c : cmds) {
					bool m = c.addrKind == 0 || (c.addrKind == 1 && (long long)k + 1 == c.line) || (c.addrKind == 2 && last) ||
						(c.addrKind == 3 && std::regex_search(line, c.addrRe));
					if (!m) continue;
					if (c.cmd == 's') {
						if (std::regex_search(line, c.re)) {
							line = std::regex_replace(line, c.re, c.rep,
								c.global ? std::regex_constants::format_default : std::regex_constants::format_first_only);
							if (c.print) res += line + "\n";
						}
					} else if (c.cmd == 'p')
						res += line + "\n";
					else if (c.cmd == 'd') {
						deleted = true;
						break;
					} else if (c.cmd == 'q') {
						quit = true;
						break;
					} else if (c.cmd == '=')
						res += std::to_string(k + 1) + "\n";
				}
				if (!deleted && !quiet) res += line + nl;
				if (quit) break;
			}
			return res;
		};
		if (inplace) {
			int r = 0;
			for (auto& f : files) {
				std::string d;
				if (!readFileW(mapPath(f), d) || !writeFileW(mapPath(f), process(d))) {
					errMsg(io, "sed: " + f + ": cannot rewrite");
					r = 1;
				}
			}
			return r;
		}
		std::vector<std::pair<std::string, std::string>> in;
		bool ok = inputs(files, io, in);
		std::string all;
		for (auto& f : in) all += f.second;
		writeAll(io.out, process(all));
		return ok ? 0 : 2;
	}

	// ------------------------------------------------------------ entry
	static void normalizeScript(std::string& s) {
		if (s.size() >= 3 && (unsigned char)s[0] == 0xEF && (unsigned char)s[1] == 0xBB && (unsigned char)s[2] == 0xBF) s.erase(0, 3);
		std::string r;
		r.reserve(s.size());
		for (size_t i = 0; i < s.size(); i++)
			if (!(s[i] == '\r' && i + 1 < s.size() && s[i + 1] == '\n')) r += s[i];
		if (r.size() >= 2 && r[0] == '#' && r[1] == '!') {
			size_t e = r.find('\n');
			r = e == std::string::npos ? std::string() : r.substr(e);
		}
		s.swap(r);
	}
	int runExitTrap(int status, Io& io) {
		if (!st.hasExitTrap) return status;
		std::string t = st.exitTrap;
		st.hasExitTrap = false;
		lastStatus = status;
		try {
			NodeP prog = parseScript(t);
			exec(prog.get(), io);
		} catch (ExitEx& e) {
			status = e.code;
		} catch (ParseError& e) {
			errMsg(io, e.msg);
		} catch (...) {
		}
		return status;
	}
	int runScript(const std::string& srcIn, Io& io) {
		std::string src = srcIn;
		normalizeScript(src);
		NodeP prog;
		try {
			prog = parseScript(src);
		} catch (ParseError& e) {
			errMsg(io, "syntax error: " + e.msg);
			return 2;
		}
		if (st.o.noexec) return 0;
		int status = 0;
		try {
			status = exec(prog.get(), io);
		} catch (ExitEx& e) {
			status = e.code;
		} catch (ReturnEx& e) {
			status = e.code;
		} catch (BreakEx&) {
			status = lastStatus;
		} catch (ContinueEx&) {
			status = lastStatus;
		}
		status = runExitTrap(status, io);
		return status & 255;
	}
	int main(const std::vector<std::string>& args) {
		Io io{GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE)};
		bool cmode = false, stdinMode = false;
		size_t i = 0;
		auto optChar = [&](char ch, bool on) {
			switch (ch) {
			case 'e': st.o.errexit = on; break;
			case 'u': st.o.nounset = on; break;
			case 'x': st.o.xtrace = on; break;
			case 'f': st.o.noglob = on; break;
			case 'n': st.o.noexec = on; break;
			case 'c': cmode = on || cmode; break;
			case 's': stdinMode = on || stdinMode; break;
			default: break;
			}
		};
		while (i < args.size()) {
			const std::string& s = args[i];
			if (s == "--") {
				i++;
				break;
			}
			if (s == "-o" || s == "+o") {
				if (i + 1 < args.size()) {
					bool on = s[0] == '-';
					const std::string& nm = args[i + 1];
					if (nm == "errexit") st.o.errexit = on;
					else if (nm == "nounset") st.o.nounset = on;
					else if (nm == "pipefail") st.o.pipefail = on;
					else if (nm == "xtrace") st.o.xtrace = on;
					else if (nm == "noglob") st.o.noglob = on;
				}
				i += 2;
				continue;
			}
			if (startsWith(s, "--")) {
				i++;
				continue;
			}
			if (s.size() > 1 && (s[0] == '-' || s[0] == '+')) {
				for (char ch : s.substr(1)) optChar(ch, s[0] == '-');
				i++;
				continue;
			}
			break;
		}
		std::string src;
		if (cmode) {
			if (i >= args.size()) {
				errMsg(io, "-c: option requires an argument");
				return 2;
			}
			src = args[i++];
			if (i < args.size()) st.arg0 = args[i++];
			st.pos.assign(args.begin() + (long)i, args.end());
		} else if (stdinMode || i >= args.size()) {
			st.pos.assign(args.begin() + (long)i, args.end());
			src = readAll(io.in);
		} else {
			st.arg0 = args[i];
			if (!readFileW(mapPath(args[i]), src)) {
				errMsg(io, args[i] + ": No such file or directory");
				return 127;
			}
			st.pos.assign(args.begin() + (long)i + 1, args.end());
		}
		return runScript(src, io);
	}
};

inline int runShellMain(const std::vector<std::wstring>& wargs) {
	std::vector<std::string> args;
	for (auto& w : wargs) args.push_back(toUtf8(w));
	try {
		Shell sh;
		return sh.main(args) & 255;
	} catch (std::exception& e) {
		writeAll(GetStdHandle(STD_ERROR_HANDLE), std::string("sh: internal error: ") + e.what() + "\n");
		return 2;
	} catch (...) {
		writeAll(GetStdHandle(STD_ERROR_HANDLE), "sh: internal error\n");
		return 2;
	}
}

inline int runEnvMain(std::vector<std::wstring> a) {
	HANDLE herr = GetStdHandle(STD_ERROR_HANDLE);
	auto err = [&](const std::string& m) { writeAll(herr, "env: " + m + "\n"); };
	EnvList env = processEnv();
	auto setE = [&](const std::wstring& k, const std::wstring& v) {
		for (auto& kv : env)
			if (ieqW(kv.first, k)) {
				kv.second = v;
				return;
			}
		env.push_back({k, v});
	};
	auto unsetE = [&](const std::wstring& k) {
		env.erase(std::remove_if(env.begin(), env.end(), [&](const auto& kv) { return ieqW(kv.first, k); }), env.end());
	};
	std::wstring chdir;
	size_t i = 0;
	while (i < a.size()) {
		std::wstring s = a[i];
		if (s == L"-i" || s == L"--ignore-environment" || s == L"-") {
			env.clear();
			i++;
			continue;
		}
		if (s == L"-u" || s == L"--unset" || s == L"-C" || s == L"--chdir") {
			if (i + 1 >= a.size()) {
				err("option requires an argument -- '" + toUtf8(s) + "'");
				return 125;
			}
			if (s == L"-u" || s == L"--unset") unsetE(a[i + 1]);
			else chdir = a[i + 1];
			i += 2;
			continue;
		}
		if (startsWithW(s, L"--unset=")) {
			unsetE(s.substr(8));
			i++;
			continue;
		}
		if (startsWithW(s, L"--chdir=")) {
			chdir = s.substr(8);
			i++;
			continue;
		}
		if (s.size() > 2 && s[0] == L'-' && s[1] == L'u') {
			unsetE(s.substr(2));
			i++;
			continue;
		}
		if (s.size() > 2 && s[0] == L'-' && s[1] == L'C') {
			chdir = s.substr(2);
			i++;
			continue;
		}
		if (s == L"-S" || s == L"--split-string" || startsWithW(s, L"--split-string=") || (s.size() > 2 && s[0] == L'-' && s[1] == L'S')) {
			std::wstring str;
			size_t eraseN = 1;
			if (s == L"-S" || s == L"--split-string") {
				if (i + 1 >= a.size()) {
					err("option requires an argument -- 'S'");
					return 125;
				}
				str = a[i + 1];
				eraseN = 2;
			} else if (startsWithW(s, L"--split-string="))
				str = s.substr(15);
			else
				str = s.substr(2);
			auto parts = splitWordsW(str);
			a.erase(a.begin() + (long)i, a.begin() + (long)(i + eraseN));
			a.insert(a.begin() + (long)i, parts.begin(), parts.end());
			continue;
		}
		if (s == L"--") {
			i++;
			break;
		}
		if (s.size() > 1 && s[0] == L'-') {
			err("invalid option '" + toUtf8(s) + "'");
			return 125;
		}
		break;
	}
	while (i < a.size()) {
		size_t eq = a[i].find(L'=');
		if (eq == std::wstring::npos || eq == 0) break;
		setE(a[i].substr(0, eq), a[i].substr(eq + 1));
		i++;
	}
	if (!chdir.empty() && !SetCurrentDirectoryW(mapPathW(chdir).c_str())) {
		err("cannot change directory to '" + toUtf8(chdir) + "'");
		return 125;
	}
	Io io{GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), herr};
	if (i >= a.size()) {
		std::string s;
		for (auto& kv : env) s += toUtf8(kv.first) + "=" + toUtf8(kv.second) + "\n";
		writeAll(io.out, s);
		return 0;
	}
	std::wstring name = a[i];
	std::vector<std::wstring> rest(a.begin() + (long)i + 1, a.end());
	std::wstring pv = envGet(env, L"PATH"), pe = envGet(env, L"PATHEXT");
	std::vector<std::wstring> cmd;
	bool cmdWrap = false;
	std::wstring stem = stemLower(name);
	bool bare = name.find_first_of(L"\\/") == std::wstring::npos || startsWithW(name, L"/bin/") || startsWithW(name, L"/usr/bin/");
	if (bare && (stem == L"sh" || stem == L"bash")) cmd = selfInvoke(L"sh");
	else if (bare && stem == L"env") cmd = selfInvoke(L"env");
	else {
		std::wstring path = findExecutable(name, pv, pe);
		if (path.empty()) {
			err("'" + toUtf8(name) + "': No such file or directory");
			return 127;
		}
		int ec = 0;
		std::string msg;
		std::vector<std::wstring> pre;
		if (!resolveLaunch(path, pv, pe, true, pre, cmdWrap, ec, msg)) {
			err("'" + toUtf8(name) + "': " + msg);
			return ec;
		}
		cmd = pre;
		cmd.push_back(path);
	}
	cmd.insert(cmd.end(), rest.begin(), rest.end());
	std::wstring blk = envBlock(env);
	bool ok = false;
	DWORD code = spawnProc(cmd, cmdWrap, io, &blk, ok);
	if (!ok) {
		err("'" + toUtf8(name) + "': cannot execute (error " + std::to_string(code) + ")");
		return code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND ? 127 : 126;
	}
	return mapExit(code);
}

inline bool ensureAnyPackageAce(const std::wstring& path) {
	BYTE sidBuf[SECURITY_MAX_SID_SIZE];
	DWORD cb = sizeof sidBuf;
	if (!CreateWellKnownSid(WinBuiltinAnyPackageSid, nullptr, sidBuf, &cb)) return false;
	PSID sid = sidBuf;
	PACL dacl = nullptr;
	PSECURITY_DESCRIPTOR sd = nullptr;
	if (GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl, nullptr, &sd) !=
		ERROR_SUCCESS)
		return false;
	const DWORD need = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
	const BYTE inh = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
	bool found = false;
	if (dacl) {
		for (DWORD i = 0; i < dacl->AceCount && !found; i++) {
			LPVOID ace = nullptr;
			if (!GetAce(dacl, i, &ace)) continue;
			auto* hdr = (ACE_HEADER*)ace;
			if (hdr->AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
			auto* aa = (ACCESS_ALLOWED_ACE*)ace;
			if (EqualSid((PSID)&aa->SidStart, sid) && (aa->Mask & need) == need && (hdr->AceFlags & inh) == inh &&
				!(hdr->AceFlags & INHERIT_ONLY_ACE))
				found = true;
		}
	}
	bool ok = found;
	if (!found) {
		EXPLICIT_ACCESSW ea{};
		ea.grfAccessPermissions = need;
		ea.grfAccessMode = GRANT_ACCESS;
		ea.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
		ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
		ea.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
		ea.Trustee.ptstrName = (LPWSTR)sid;
		PACL nd = nullptr;
		if (SetEntriesInAclW(1, &ea, dacl, &nd) == ERROR_SUCCESS) {
			ok = SetNamedSecurityInfoW((LPWSTR)path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, nd, nullptr) ==
				ERROR_SUCCESS;
			LocalFree(nd);
		}
	}
	LocalFree(sd);
	return ok;
}

}  // namespace detail

// Returns -1 when this process is not being invoked as a POSIX tool;
// otherwise runs the tool and returns its exit status (0..255).
inline int maybeDispatchPosixTool(int argc, wchar_t** argv) {
	std::wstring stem = detail::stemLower(detail::selfExe());
	std::vector<std::wstring> rest;
	if (stem == L"sh" || stem == L"bash" || stem == L"env") {
		for (int i = 1; i < argc; i++) rest.push_back(argv[i]);
		return stem == L"env" ? detail::runEnvMain(rest) : detail::runShellMain(rest);
	}
	if (argc >= 2 && (wcscmp(argv[1], L"posix-sh") == 0 || wcscmp(argv[1], L"posix-env") == 0)) {
		for (int i = 2; i < argc; i++) rest.push_back(argv[i]);
		return wcscmp(argv[1], L"posix-env") == 0 ? detail::runEnvMain(rest) : detail::runShellMain(rest);
	}
	return -1;
}

// Materializes sh.exe / bash.exe / env.exe copies of `executablePath` into a
// deterministic, AppContainer-readable directory under the temp path.
inline bool materializePosixShimDir(const std::wstring& executablePath, std::wstring& outShimDir) {
	WIN32_FILE_ATTRIBUTE_DATA fa{};
	if (!GetFileAttributesExW(executablePath.c_str(), GetFileExInfoStandard, &fa)) return false;
	uint64_t size = ((uint64_t)fa.nFileSizeHigh << 32) | fa.nFileSizeLow;
	uint64_t h = 1469598103934665603ull;
	auto mix = [&](const void* p, size_t n) {
		for (size_t i = 0; i < n; i++) {
			h ^= ((const unsigned char*)p)[i];
			h *= 1099511628211ull;
		}
	};
	mix(&size, sizeof size);
	mix(&fa.ftLastWriteTime, sizeof fa.ftLastWriteTime);
	wchar_t hex[17];
	swprintf(hex, 17, L"%016llx", (unsigned long long)h);
	std::wstring dir = detail::tempDirW();
	if (!dir.empty() && dir.back() != L'\\') dir += L'\\';
	dir += L"bound-lowbox-posix-";
	dir += hex;
	if (!CreateDirectoryW(dir.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS) return false;
	if (!detail::ensureAnyPackageAce(dir)) return false;
	auto matches = [&](const std::wstring& p) {
		WIN32_FILE_ATTRIBUTE_DATA d{};
		return GetFileAttributesExW(p.c_str(), GetFileExInfoStandard, &d) && (((uint64_t)d.nFileSizeHigh << 32) | d.nFileSizeLow) == size;
	};
	for (const wchar_t* name : {L"sh.exe", L"bash.exe", L"env.exe"}) {
		std::wstring dst = dir + L"\\" + name;
		if (matches(dst)) continue;
		std::wstring tmp = dst + L".tmp." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(GetTickCount64());
		if (!CopyFileW(executablePath.c_str(), tmp.c_str(), FALSE)) return false;
		if (!MoveFileExW(tmp.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING)) {
			DeleteFileW(tmp.c_str());
			if (!matches(dst)) return false;
		}
	}
	outShimDir = dir;
	return true;
}

// PATH value for a lowbox child: shimDir first, and any `<GitRoot>\cmd` entry
// swapped for `<GitRoot>\mingw64\bin` so the Git\cmd\git.exe wrapper cannot
// prepend Git\usr\bin (MSYS2 sh.exe) ahead of the shim directory.
inline std::wstring buildLowboxChildPathEnv(const std::wstring& shimDir) {
	DWORD n = GetEnvironmentVariableW(L"PATH", nullptr, 0);
	std::wstring path;
	if (n > 0) {
		path.resize(n);
		DWORD got = GetEnvironmentVariableW(L"PATH", &path[0], n);
		path.resize(got);
	}
	std::wstring out = shimDir;
	std::wstring nshim = detail::normDir(shimDir);
	for (auto& e : detail::splitW(path, L';')) {
		if (e.empty()) continue;
		std::wstring d = e;
		std::wstring nd = detail::normDir(d);
		if (nd == nshim) continue;
		if (nd.size() > 4 && nd.compare(nd.size() - 4, 4, L"\\cmd") == 0) {
			std::wstring root = d;
			if (root.size() >= 2 && root.front() == L'"' && root.back() == L'"') root = root.substr(1, root.size() - 2);
			while (!root.empty() && (root.back() == L'\\' || root.back() == L'/')) root.pop_back();
			root.resize(root.size() - 4);
			std::wstring mb = root + L"\\mingw64\\bin";
			if (detail::isFileW(mb + L"\\git.exe")) d = mb;
		}
		out += L';';
		out += d;
	}
	return out;
}

}  // namespace lowbox_posix
