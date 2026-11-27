#include "protocol.hpp"

#include <cassert>
#include <cstdint>
#include <iostream>
#include <sys/socket.h>
#include <thread>
#include <unistd.h>
#include <vector>

namespace {
void blocking_round_trip() {
    int fds[2]{};
    assert(::socketpair(AF_UNIX, SOCK_STREAM, 0, fds) == 0);

    const std::string payload = "protocol-round-trip";
    constexpr std::uint32_t request_id = 4242;

    std::thread sender([&] {
        const bool ok = qtcp::send_text_frame(
            fds[0], qtcp::MessageType::System, payload, request_id);
        assert(ok);
        ::shutdown(fds[0], SHUT_RDWR);
        ::close(fds[0]);
    });

    qtcp::Frame frame;
    const bool received = qtcp::recv_frame(fds[1], frame);
    assert(received);
    assert(frame.version == qtcp::kProtocolVersion);
    assert(frame.type == qtcp::MessageType::System);
    assert(frame.request_id == request_id);
    assert(qtcp::to_string(frame.payload) == payload);

    ::close(fds[1]);
    sender.join();
}

void incremental_parser_handles_partial_and_multiple_frames() {
    const auto first = qtcp::encode_text_frame(qtcp::MessageType::Text, "alpha", 10);
    const auto second = qtcp::encode_text_frame(qtcp::MessageType::System, "beta", 11);
    assert(!first.empty());
    assert(!second.empty());

    std::vector<std::uint8_t> buffer;
    buffer.insert(buffer.end(), first.begin(), first.begin() + 5);

    qtcp::Frame frame;
    assert(qtcp::try_extract_frame(buffer, frame) == qtcp::ParseResult::NeedMore);

    buffer.insert(buffer.end(), first.begin() + 5, first.end());
    buffer.insert(buffer.end(), second.begin(), second.end());

    assert(qtcp::try_extract_frame(buffer, frame) == qtcp::ParseResult::FrameReady);
    assert(frame.type == qtcp::MessageType::Text);
    assert(frame.request_id == 10);
    assert(qtcp::to_string(frame.payload) == "alpha");

    assert(qtcp::try_extract_frame(buffer, frame) == qtcp::ParseResult::FrameReady);
    assert(frame.type == qtcp::MessageType::System);
    assert(frame.request_id == 11);
    assert(qtcp::to_string(frame.payload) == "beta");
    assert(buffer.empty());
}

void parser_rejects_wrong_version() {
    auto wire = qtcp::encode_text_frame(qtcp::MessageType::Text, "bad-version", 12);
    assert(wire.size() >= qtcp::kHeaderSize);
    wire[4] = static_cast<std::uint8_t>(qtcp::kProtocolVersion + 1);

    qtcp::Frame frame;
    assert(qtcp::try_extract_frame(wire, frame) == qtcp::ParseResult::Invalid);
}
} // namespace

int main() {
    blocking_round_trip();
    incremental_parser_handles_partial_and_multiple_frames();
    parser_rejects_wrong_version();
    std::cout << "protocol blocking + incremental parser tests passed\n";
    return 0;
}
