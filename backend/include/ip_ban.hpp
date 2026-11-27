#pragma once

#include <cstdint>
#include <string>
#include <unordered_set>

struct sockaddr;

namespace mensinet::ip_ban {

std::string configured_file_path();
bool normalize_ip(const std::string& address, std::string& canonical);
std::string normalize_ip(const sockaddr* address);
bool is_banned(const sockaddr* address,
               const std::unordered_set<std::string>& banned_ips);
bool parse_ban_json(const std::string& json, std::int64_t now_ms,
                    std::unordered_set<std::string>& banned_ips,
                    std::string& error);
bool load_banned_ips(const std::string& path, std::unordered_set<std::string>& banned_ips,
                     std::string& error);

} // namespace mensinet::ip_ban
