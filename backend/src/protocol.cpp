#include "protocol.hpp"

#include <arpa/inet.h>
#include <cerrno>
#include <cstring>
#include <sys/socket.h>

namespace qtcp {

std::vector<std::uint8_t> encode_frame(MessageType type,
                                       const std::vector<std::uint8_t>& payload,
                                       std::uint32_t request_id) {
    if (payload.size() > kMaxPayload) return {};

    std::vector<std::uint8_t> wire(kHeaderSize + payload.size());
    const std::uint32_t net_len = htonl(static_cast<std::uint32_t>(payload.size()));
    const std::uint32_t net_request_id = htonl(request_id);

    std::memcpy(wire.data(), &net_len, sizeof(net_len));
    wire[4] = kProtocolVersion;
    wire[5] = static_cast<std::uint8_t>(type);
    std::memcpy(wire.data() + 6, &net_request_id, sizeof(net_request_id));
    if (!payload.empty()) {
        std::memcpy(wire.data() + kHeaderSize, payload.data(), payload.size());
    }
    return wire;
}

std::vector<std::uint8_t> encode_text_frame(MessageType type,
                                            const std::string& text,
                                            std::uint32_t request_id) {
    return encode_frame(type, to_bytes(text), request_id);
}

ParseResult try_extract_frame(std::vector<std::uint8_t>& buffer, Frame& frame) {
    if (buffer.size() < kHeaderSize) return ParseResult::NeedMore;

    std::uint32_t net_len{};
    std::uint32_t net_request_id{};
    std::memcpy(&net_len, buffer.data(), sizeof(net_len));
    std::memcpy(&net_request_id, buffer.data() + 6, sizeof(net_request_id));

    const auto payload_len = ntohl(net_len);
    if (payload_len > kMaxPayload) return ParseResult::Invalid;
    if (buffer[4] != kProtocolVersion) return ParseResult::Invalid;

    const std::size_t total = kHeaderSize + static_cast<std::size_t>(payload_len);
    if (buffer.size() < total) return ParseResult::NeedMore;

    frame.version = buffer[4];
    frame.type = static_cast<MessageType>(buffer[5]);
    frame.request_id = ntohl(net_request_id);
    frame.payload.assign(buffer.begin() + static_cast<std::ptrdiff_t>(kHeaderSize),
                         buffer.begin() + static_cast<std::ptrdiff_t>(total));

    buffer.erase(buffer.begin(), buffer.begin() + static_cast<std::ptrdiff_t>(total));
    return ParseResult::FrameReady;
}

bool send_all(int fd, const void* data, std::size_t len) {
    const auto* ptr = static_cast<const std::uint8_t*>(data);
    std::size_t sent = 0;
    while (sent < len) {
        const auto n = ::send(fd, ptr + sent, len - sent, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        sent += static_cast<std::size_t>(n);
    }
    return true;
}

bool recv_all(int fd, void* data, std::size_t len) {
    auto* ptr = static_cast<std::uint8_t*>(data);
    std::size_t received = 0;
    while (received < len) {
        const auto n = ::recv(fd, ptr + received, len - received, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        received += static_cast<std::size_t>(n);
    }
    return true;
}

bool send_frame(int fd, MessageType type, const std::vector<std::uint8_t>& payload,
                std::uint32_t request_id) {
    const auto wire = encode_frame(type, payload, request_id);
    if (wire.empty() && !payload.empty()) return false;
    return send_all(fd, wire.data(), wire.size());
}

bool send_text_frame(int fd, MessageType type, const std::string& text,
                     std::uint32_t request_id) {
    return send_frame(fd, type, to_bytes(text), request_id);
}

bool recv_frame(int fd, Frame& frame) {
    std::uint8_t header[kHeaderSize]{};
    if (!recv_all(fd, header, sizeof(header))) return false;

    std::uint32_t net_len{};
    std::uint32_t net_request_id{};
    std::memcpy(&net_len, header, sizeof(net_len));
    std::memcpy(&net_request_id, header + 6, sizeof(net_request_id));

    const auto len = ntohl(net_len);
    if (len > kMaxPayload) return false;

    frame.version = header[4];
    if (frame.version != kProtocolVersion) return false;

    frame.type = static_cast<MessageType>(header[5]);
    frame.request_id = ntohl(net_request_id);
    frame.payload.resize(len);
    return len == 0 || recv_all(fd, frame.payload.data(), len);
}

std::vector<std::uint8_t> to_bytes(const std::string& value) {
    return {value.begin(), value.end()};
}

std::string to_string(const std::vector<std::uint8_t>& value) {
    return {value.begin(), value.end()};
}

} // namespace qtcp
