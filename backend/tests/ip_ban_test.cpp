#include "ip_ban.hpp"

#include <arpa/inet.h>
#include <cassert>
#include <iostream>
#include <netinet/in.h>
#include <string>
#include <unordered_set>

int main() {
    std::string canonical;
    assert(mensinet::ip_ban::normalize_ip("192.0.2.7", canonical));
    assert(canonical == "192.0.2.7");
    assert(mensinet::ip_ban::normalize_ip("::ffff:192.0.2.7", canonical));
    assert(canonical == "192.0.2.7");
    assert(mensinet::ip_ban::normalize_ip("2001:0db8:0:0:0:0:0:1", canonical));
    assert(canonical == "2001:db8::1");
    assert(!mensinet::ip_ban::normalize_ip("not-an-ip", canonical));

    sockaddr_in6 mapped{};
    mapped.sin6_family = AF_INET6;
    assert(::inet_pton(AF_INET6, "::ffff:192.0.2.7", &mapped.sin6_addr) == 1);
    const std::unordered_set<std::string> matching_bans{"192.0.2.7"};
    assert(mensinet::ip_ban::is_banned(
        reinterpret_cast<const sockaddr*>(&mapped), matching_bans));

    constexpr std::int64_t now_ms = 1'800'000'000'000;
    const std::string json = R"([
      {"ip":"192.0.2.7","reason":"test","banned_at":"2026-01-01T00:00:00Z",
       "banned_by":"admin","type":"permanent","expires_at":null},
      {"ip":"2001:db8::1","reason":"active","banned_at":"2026-01-01T00:00:00Z",
       "banned_by":"admin","type":"temporary","expires_at":1800000000001},
      {"ip":"198.51.100.8","reason":"expired","banned_at":"2026-01-01T00:00:00Z",
       "banned_by":"admin","type":"temporary","expires_at":1800000000000},
      {"ip":"::ffff:192.0.2.7","reason":"duplicate","banned_at":"2026-01-01T00:00:00Z",
       "banned_by":"admin","type":"temporary","expires_at":null}
    ])";
    std::unordered_set<std::string> ips;
    std::string error;
    assert(mensinet::ip_ban::parse_ban_json(json, now_ms, ips, error));
    assert(ips.count("192.0.2.7") == 1);
    assert(ips.count("2001:db8::1") == 1);
    assert(ips.count("198.51.100.8") == 0);

    assert(!mensinet::ip_ban::parse_ban_json("{}", now_ms, ips, error));
    assert(!error.empty());
    assert(ips.empty());

    std::cout << "IP ban tests passed\n";
}
