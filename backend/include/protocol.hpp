#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace qtcp {

constexpr std::uint8_t kProtocolVersion = 1;
constexpr std::uint32_t kMaxPayload = 16U * 1024U * 1024U;
constexpr std::size_t kHeaderSize = 10;

enum class MessageType : std::uint8_t {
    Text = 1,
    FileMeta = 2,
    FileChunk = 3,
    FileEnd = 4,
    System = 5,
    Quit = 6,
    Register = 7
};

// Wire header (10 bytes total):
// [payload length:4][version:1][type:1][request id:4]
// request_id acts as a correlation ID so responses can be matched to requests.
// Register payload is "user" or "monitor" and lets observability traffic stay
// separate from real user traffic in server metrics.
struct Frame {
    std::uint8_t version{kProtocolVersion};
    MessageType type{};
    std::uint32_t request_id{0};
    std::vector<std::uint8_t> payload;
};

enum class ParseResult {
    NeedMore,
    FrameReady,
    Invalid
};

// Blocking helpers used by the CLI client and baseline threaded server.
bool send_all(int fd, const void* data, std::size_t len);
bool recv_all(int fd, void* data, std::size_t len);
bool send_frame(int fd, MessageType type, const std::vector<std::uint8_t>& payload,
                std::uint32_t request_id = 0);
bool send_text_frame(int fd, MessageType type, const std::string& text,
                     std::uint32_t request_id = 0);
bool recv_frame(int fd, Frame& frame);

// Event-driven helpers used by the non-blocking epoll server.
std::vector<std::uint8_t> encode_frame(MessageType type,
                                       const std::vector<std::uint8_t>& payload,
                                       std::uint32_t request_id = 0);
std::vector<std::uint8_t> encode_text_frame(MessageType type,
                                            const std::string& text,
                                            std::uint32_t request_id = 0);
ParseResult try_extract_frame(std::vector<std::uint8_t>& buffer, Frame& frame);

std::vector<std::uint8_t> to_bytes(const std::string& value);
std::string to_string(const std::vector<std::uint8_t>& value);

} // namespace qtcp
