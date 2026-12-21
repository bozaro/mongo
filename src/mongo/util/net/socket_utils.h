// Copyright (c) MongoDB, Inc.
// SPDX-License-Identifier: SSPL-1.0

#pragma once

#include "mongo/logv2/log_severity.h"
#include "mongo/util/duration.h"
#include "mongo/util/modules.h"

#include <string>
#include <string_view>

namespace [[MONGO_MOD_PUBLIC]] mongo {

inline constexpr Seconds kMaxKeepIdleSecs{300};
inline constexpr Seconds kMaxKeepIntvlSecs{1};


void setSocketKeepAliveParams(int sock,
                              logv2::LogSeverity errorLogSeverity,
                              Seconds maxKeepIdleSecs = kMaxKeepIdleSecs,
                              Seconds maxKeepIntvlSecs = kMaxKeepIntvlSecs);

/**
 * Configures TCP-level liveness probing ("heartbeats") on an egress socket:
 *  - keepalive idle/interval: applied with the same "only tighten, never raise" (applyMax)
 *    semantics as setSocketKeepAliveParams, so the defaults preserve prior egress behavior
 *    exactly. The kernel sends probe packets while the connection is idle, e.g. while the
 *    response to a long-running command is pending;
 *  - keepCount (TCP_KEEPCNT) and userTimeout (Linux TCP_USER_TIMEOUT): new knobs applied only
 *    when non-zero. userTimeout bounds how long transmitted data may remain unacknowledged
 *    before the kernel aborts the connection, detecting peers that silently drop packets
 *    (blackholes) even while a request is in flight, when keepalive probes do not fire because
 *    data is outstanding.
 * A 'keepCount' of 0 leaves the OS default probe count; a 'userTimeout' of 0 disables the
 * user timeout. Unsupported options on a given platform are skipped.
 */
void setSocketHeartbeatParams(int sock,
                              logv2::LogSeverity severity,
                              Seconds keepIdle,
                              Seconds keepInterval,
                              int keepCount,
                              Milliseconds userTimeout);

std::string makeUnixSockPath(int port, std::string_view label = "");
std::string makeProxyUnixSockPath(int port, std::string_view prefix);

/**
 * Extracts the port number from the specified unix domain socket path name, under the assumption
 * that the path was produced by a call to makeUnixSockPath, which takes a port number as an
 * argument.
 * Returns -1 if an error occurs.
 * Note that this function assumes that the port passed to makeUnixSockPath was not negative.
 */
int parsePortFromUnixSockPath(std::string_view path);

inline bool isUnixDomainSocket(std::string_view hostname) {
    return hostname.find('/') != std::string::npos;
}

#ifndef _WIN32
void setUnixDomainSocketPermissions(const std::string& path, int permissions);
void setUnixDomainSocketGroup(const std::string& path, gid_t gid);
#endif

// If an ip address is passed in, just return that.  If a hostname is passed
// in, look up its ip and return that.  Returns "" on failure.
std::string hostbyname(const char* hostname);

void enableIPv6(bool state = true);
bool IPv6Enabled();

/** this is not cache and does a syscall */
std::string getHostName();

/** this is cached, so if changes during the process lifetime
 * will be stale */
std::string getHostNameCached();


/**
 * Returns getHostNameCached():<port>.
 */
std::string prettyHostNameAndPort(int port);

/**
 * Returns getHostNameCached(), or getHostNameCached():<port> if running on a non-default port.
 */
std::string prettyHostName(int port);

}  // namespace mongo
