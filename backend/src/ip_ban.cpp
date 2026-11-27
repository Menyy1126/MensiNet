#include "ip_ban.hpp"

#include <arpa/inet.h>
#include <array>
#include <cerrno>
#include <charconv>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <netinet/in.h>
#include <string_view>
#include <system_error>

namespace mensinet::ip_ban {
namespace {

class JsonReader {
public:
    explicit JsonReader(const std::string& input) : input_(input) {}

    bool parse_bans(std::int64_t now_ms, std::unordered_set<std::string>& ips,
                    std::string& error) {
        skip_space();
        if (!consume('[')) return fail(error, "top-level value must be an array");
        skip_space();
        if (consume(']')) return finish(error);

        while (true) {
            std::string ip;
            std::string type;
            bool has_ip = false;
            bool has_reason = false;
            bool has_banned_at = false;
            bool has_banned_by = false;
            bool has_type = false;
            bool has_expiry = false;
            bool expiry_is_null = false;
            std::int64_t expiry = 0;

            if (!parse_object(ip, has_ip, has_reason, has_banned_at, has_banned_by,
                              type, has_type, has_expiry,
                              expiry_is_null, expiry, error)) return false;
            if (!has_ip || !has_reason || !has_banned_at || !has_banned_by ||
                !has_type || !has_expiry) {
                return fail(error, "ban entry is missing a required field");
            }
            if (type != "permanent" && type != "temporary") {
                return fail(error, "ban entry type must be permanent or temporary");
            }

            std::string canonical;
            if (!normalize_ip(ip, canonical)) {
                return fail(error, "ban entry has an invalid IP address");
            }
            if (type != "temporary" || expiry_is_null || expiry > now_ms) {
                ips.insert(std::move(canonical));
            }

            skip_space();
            if (consume(']')) return finish(error);
            if (!consume(',')) return fail(error, "expected ',' or ']' after ban entry");
            skip_space();
        }
    }

private:
    bool parse_object(std::string& ip, bool& has_ip, bool& has_reason,
                      bool& has_banned_at, bool& has_banned_by, std::string& type,
                      bool& has_type, bool& has_expiry, bool& expiry_is_null,
                      std::int64_t& expiry, std::string& error) {
        if (!consume('{')) return fail(error, "array items must be objects");
        skip_space();
        if (consume('}')) return true;

        while (true) {
            std::string key;
            if (!parse_string(key, error)) return false;
            skip_space();
            if (!consume(':')) return fail(error, "expected ':' after object key");
            skip_space();

            if (key == "ip") {
                if (has_ip) return fail(error, "duplicate ip field");
                has_ip = true;
                if (!parse_string(ip, error)) return false;
            } else if (key == "reason" || key == "banned_at" || key == "banned_by") {
                bool* found = key == "reason" ? &has_reason
                              : key == "banned_at" ? &has_banned_at : &has_banned_by;
                if (*found) return fail(error, "duplicate " + key + " field");
                *found = true;
                std::string ignored;
                if (!parse_string(ignored, error)) return false;
            } else if (key == "type") {
                if (has_type) return fail(error, "duplicate type field");
                has_type = true;
                if (!parse_string(type, error)) return false;
            } else if (key == "expires_at") {
                if (has_expiry) return fail(error, "duplicate expires_at field");
                has_expiry = true;
                if (consume_literal("null")) {
                    expiry_is_null = true;
                } else if (!parse_integer(expiry, error)) {
                    return false;
                }
            } else if (!skip_value(error)) {
                return false;
            }

            skip_space();
            if (consume('}')) return true;
            if (!consume(',')) return fail(error, "expected ',' or '}' in ban entry");
            skip_space();
        }
    }

    bool parse_string(std::string& output, std::string& error) {
        if (!consume('"')) return fail(error, "expected a JSON string");
        output.clear();
        while (position_ < input_.size()) {
            const unsigned char c = static_cast<unsigned char>(input_[position_++]);
            if (c == '"') return true;
            if (c < 0x20) return fail(error, "unescaped control character in string");
            if (c != '\\') {
                output.push_back(static_cast<char>(c));
                continue;
            }
            if (position_ >= input_.size()) return fail(error, "incomplete string escape");
            const char escaped = input_[position_++];
            switch (escaped) {
                case '"': output.push_back('"'); break;
                case '\\': output.push_back('\\'); break;
                case '/': output.push_back('/'); break;
                case 'b': output.push_back('\b'); break;
                case 'f': output.push_back('\f'); break;
                case 'n': output.push_back('\n'); break;
                case 'r': output.push_back('\r'); break;
                case 't': output.push_back('\t'); break;
                case 'u': {
                    std::uint32_t codepoint = 0;
                    if (!parse_hex_quad(codepoint, error)) return false;
                    if (codepoint >= 0xd800 && codepoint <= 0xdbff) {
                        if (position_ + 2 > input_.size() ||
                            input_[position_] != '\\' || input_[position_ + 1] != 'u') {
                            return fail(error, "unpaired high surrogate in string");
                        }
                        position_ += 2;
                        std::uint32_t low = 0;
                        if (!parse_hex_quad(low, error) || low < 0xdc00 || low > 0xdfff) {
                            return fail(error, "invalid low surrogate in string");
                        }
                        codepoint = 0x10000 + ((codepoint - 0xd800) << 10) + (low - 0xdc00);
                    } else if (codepoint >= 0xdc00 && codepoint <= 0xdfff) {
                        return fail(error, "unpaired low surrogate in string");
                    }
                    append_utf8(output, codepoint);
                    break;
                }
                default: return fail(error, "invalid string escape");
            }
        }
        return fail(error, "unterminated JSON string");
    }

    bool parse_integer(std::int64_t& value, std::string& error) {
        const std::size_t start = position_;
        if (position_ < input_.size() && input_[position_] == '-') ++position_;
        if (position_ >= input_.size() || input_[position_] < '0' || input_[position_] > '9') {
            return fail(error, "expires_at must be null or an integer");
        }
        if (input_[position_] == '0') {
            ++position_;
            if (position_ < input_.size() && input_[position_] >= '0' && input_[position_] <= '9') {
                return fail(error, "invalid integer in expires_at");
            }
        } else {
            while (position_ < input_.size() && input_[position_] >= '0' && input_[position_] <= '9') {
                ++position_;
            }
        }
        const auto result = std::from_chars(input_.data() + start,
                                            input_.data() + position_, value);
        if (result.ec != std::errc{} || result.ptr != input_.data() + position_) {
            return fail(error, "expires_at integer is out of range");
        }
        return true;
    }

    bool skip_value(std::string& error) {
        skip_space();
        if (position_ >= input_.size()) return fail(error, "unexpected end of JSON value");
        if (input_[position_] == '"') {
            std::string ignored;
            return parse_string(ignored, error);
        }
        if (input_[position_] == '{') {
            ++position_;
            skip_space();
            if (consume('}')) return true;
            while (true) {
                std::string key;
                if (!parse_string(key, error)) return false;
                skip_space();
                if (!consume(':')) return fail(error, "expected ':' in JSON object");
                skip_space();
                if (!skip_value(error)) return false;
                skip_space();
                if (consume('}')) return true;
                if (!consume(',')) return fail(error, "expected ',' in JSON object");
                skip_space();
            }
        }
        if (input_[position_] == '[') {
            ++position_;
            skip_space();
            if (consume(']')) return true;
            while (true) {
                if (!skip_value(error)) return false;
                skip_space();
                if (consume(']')) return true;
                if (!consume(',')) return fail(error, "expected ',' in JSON array");
                skip_space();
            }
        }
        if (consume_literal("true") || consume_literal("false") || consume_literal("null")) return true;
        const std::size_t start = position_;
        if (input_[position_] == '-') ++position_;
        if (position_ < input_.size() && input_[position_] == '0') {
            ++position_;
        } else {
            const std::size_t digits = position_;
            while (position_ < input_.size() && input_[position_] >= '0' && input_[position_] <= '9') ++position_;
            if (digits == position_) return fail(error, "invalid JSON value");
        }
        if (position_ < input_.size() && input_[position_] == '.') {
            ++position_;
            const std::size_t digits = position_;
            while (position_ < input_.size() && input_[position_] >= '0' && input_[position_] <= '9') ++position_;
            if (digits == position_) return fail(error, "invalid JSON number");
        }
        if (position_ < input_.size() && (input_[position_] == 'e' || input_[position_] == 'E')) {
            ++position_;
            if (position_ < input_.size() && (input_[position_] == '+' || input_[position_] == '-')) ++position_;
            const std::size_t digits = position_;
            while (position_ < input_.size() && input_[position_] >= '0' && input_[position_] <= '9') ++position_;
            if (digits == position_) return fail(error, "invalid JSON exponent");
        }
        if (position_ == start) return fail(error, "invalid JSON value");
        return true;
    }

    bool parse_hex_quad(std::uint32_t& value, std::string& error) {
        if (position_ + 4 > input_.size()) return fail(error, "incomplete unicode escape");
        value = 0;
        for (int i = 0; i < 4; ++i) {
            const char c = input_[position_++];
            value <<= 4;
            if (c >= '0' && c <= '9') value |= static_cast<std::uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') value |= static_cast<std::uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') value |= static_cast<std::uint32_t>(c - 'A' + 10);
            else return fail(error, "invalid unicode escape");
        }
        return true;
    }

    static void append_utf8(std::string& output, std::uint32_t cp) {
        if (cp <= 0x7f) output.push_back(static_cast<char>(cp));
        else if (cp <= 0x7ff) {
            output.push_back(static_cast<char>(0xc0 | (cp >> 6)));
            output.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
        } else if (cp <= 0xffff) {
            output.push_back(static_cast<char>(0xe0 | (cp >> 12)));
            output.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3f)));
            output.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
        } else {
            output.push_back(static_cast<char>(0xf0 | (cp >> 18)));
            output.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3f)));
            output.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3f)));
            output.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
        }
    }

    bool finish(std::string& error) {
        skip_space();
        return position_ == input_.size() || fail(error, "trailing data after JSON array");
    }

    bool fail(std::string& error, const std::string& message) const {
        error = message + " at byte " + std::to_string(position_);
        return false;
    }

    void skip_space() {
        while (position_ < input_.size() &&
               (input_[position_] == ' ' || input_[position_] == '\t' ||
                input_[position_] == '\r' || input_[position_] == '\n')) ++position_;
    }

    bool consume(char c) {
        if (position_ < input_.size() && input_[position_] == c) {
            ++position_;
            return true;
        }
        return false;
    }

    bool consume_literal(std::string_view literal) {
        if (input_.compare(position_, literal.size(), literal) == 0) {
            position_ += literal.size();
            return true;
        }
        return false;
    }

    const std::string& input_;
    std::size_t position_{0};
};

std::int64_t current_epoch_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

} // namespace

std::string configured_file_path() {
    const char* configured = std::getenv("MENSINET_BAN_FILE");
    return configured && *configured ? configured : "/data/moderation/bans.json";
}

bool normalize_ip(const std::string& address, std::string& canonical) {
    in_addr ipv4{};
    if (::inet_pton(AF_INET, address.c_str(), &ipv4) == 1) {
        std::array<char, INET_ADDRSTRLEN> text{};
        if (!::inet_ntop(AF_INET, &ipv4, text.data(), text.size())) return false;
        canonical = text.data();
        return true;
    }

    in6_addr ipv6{};
    if (::inet_pton(AF_INET6, address.c_str(), &ipv6) != 1) return false;
    if (IN6_IS_ADDR_V4MAPPED(&ipv6)) {
        std::memcpy(&ipv4, &ipv6.s6_addr[12], sizeof(ipv4));
        std::array<char, INET_ADDRSTRLEN> text{};
        if (!::inet_ntop(AF_INET, &ipv4, text.data(), text.size())) return false;
        canonical = text.data();
        return true;
    }
    std::array<char, INET6_ADDRSTRLEN> text{};
    if (!::inet_ntop(AF_INET6, &ipv6, text.data(), text.size())) return false;
    canonical = text.data();
    return true;
}

std::string normalize_ip(const sockaddr* address) {
    if (!address) return {};
    char text[INET6_ADDRSTRLEN]{};
    if (address->sa_family == AF_INET) {
        const auto* ipv4 = reinterpret_cast<const sockaddr_in*>(address);
        if (!::inet_ntop(AF_INET, &ipv4->sin_addr, text, sizeof(text))) return {};
    } else if (address->sa_family == AF_INET6) {
        const auto* ipv6 = reinterpret_cast<const sockaddr_in6*>(address);
        if (!::inet_ntop(AF_INET6, &ipv6->sin6_addr, text, sizeof(text))) return {};
    } else {
        return {};
    }
    std::string canonical;
    return normalize_ip(text, canonical) ? canonical : std::string{};
}

bool is_banned(const sockaddr* address,
               const std::unordered_set<std::string>& banned_ips) {
    const std::string canonical = normalize_ip(address);
    return !canonical.empty() && banned_ips.count(canonical) != 0;
}

bool parse_ban_json(const std::string& json, std::int64_t now_ms,
                    std::unordered_set<std::string>& banned_ips,
                    std::string& error) {
    banned_ips.clear();
    error.clear();
    JsonReader reader(json);
    if (!reader.parse_bans(now_ms, banned_ips, error)) {
        banned_ips.clear();
        return false;
    }
    return true;
}

bool load_banned_ips(const std::string& path, std::unordered_set<std::string>& banned_ips,
                     std::string& error) {
    banned_ips.clear();
    error.clear();
    std::ifstream file(path, std::ios::binary);
    if (!file) {
        std::error_code ec;
        const bool exists = std::filesystem::exists(path, ec);
        if (!ec && !exists) return true;
        error = "cannot read ban file '" + path + "'";
        if (ec) error += ": " + ec.message();
        else if (errno != 0) error += ": " + std::string(std::strerror(errno));
        return false;
    }

    const std::string contents{std::istreambuf_iterator<char>(file),
                               std::istreambuf_iterator<char>()};
    if (file.bad()) {
        error = "error reading ban file '" + path + "'";
        return false;
    }
    if (!parse_ban_json(contents, current_epoch_ms(), banned_ips, error)) {
        error = "invalid ban file '" + path + "': " + error;
        return false;
    }
    return true;
}

} // namespace mensinet::ip_ban
