#include "protocol.hpp"

#include <arpa/inet.h>
#include <atomic>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <netinet/in.h>
#include <string>
#include <sys/socket.h>
#include <thread>
#include <unistd.h>
#include <vector>

namespace fs = std::filesystem;
using qtcp::MessageType;

namespace {
std::atomic<bool> g_running{true};
std::atomic<std::uint32_t> g_next_request_id{1};

std::uint32_t next_request_id() {
    return g_next_request_id.fetch_add(1);
}

void receiver_loop(int fd) {
    qtcp::Frame frame;
    while (g_running && qtcp::recv_frame(fd, frame)) {
        const std::string prefix = frame.request_id == 0
            ? ""
            : " [request_id=" + std::to_string(frame.request_id) + "]";
        switch (frame.type) {
            case MessageType::Text:
                std::cout << "\n" << qtcp::to_string(frame.payload) << "\n> " << std::flush;
                break;
            case MessageType::System:
                std::cout << "\n[SYSTEM]" << prefix << " "
                          << qtcp::to_string(frame.payload) << "\n> " << std::flush;
                break;
            default:
                break;
        }
    }
    g_running = false;
}

bool send_file(int fd, const fs::path& path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) {
        std::cerr << "Cannot open file: " << path << '\n';
        return false;
    }

    const auto request_id = next_request_id();
    if (!qtcp::send_text_frame(fd, MessageType::FileMeta,
                               path.filename().string(), request_id)) return false;

    constexpr std::size_t kChunkSize = 64 * 1024;
    std::vector<std::uint8_t> buffer(kChunkSize);
    while (in) {
        in.read(reinterpret_cast<char*>(buffer.data()),
                static_cast<std::streamsize>(buffer.size()));
        const auto count = in.gcount();
        if (count > 0) {
            std::vector<std::uint8_t> chunk(buffer.begin(), buffer.begin() + count);
            if (!qtcp::send_frame(fd, MessageType::FileChunk, chunk, request_id)) return false;
        }
    }
    return qtcp::send_frame(fd, MessageType::FileEnd, {}, request_id);
}
} // namespace

int main(int argc, char* argv[]) {
    if (argc < 2) {
        std::cerr << "Usage: " << argv[0] << " <server_ip> [port]\n";
        return 1;
    }

    const std::string host = argv[1];
    const int port = (argc > 2) ? std::stoi(argv[2]) : 9000;

    const int fd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        std::perror("socket");
        return 1;
    }

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<std::uint16_t>(port));
    if (::inet_pton(AF_INET, host.c_str(), &addr.sin_addr) != 1) {
        std::cerr << "Invalid IPv4 address: " << host << '\n';
        ::close(fd);
        return 1;
    }

    if (::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) < 0) {
        std::perror("connect");
        ::close(fd);
        return 1;
    }

    // Explicitly identify this connection as user traffic. The server uses the
    // role to keep dashboard/monitoring traffic out of user-facing metrics.
    if (!qtcp::send_text_frame(fd, MessageType::Register, "user", next_request_id())) {
        std::cerr << "Could not register client role.\n";
        ::close(fd);
        return 1;
    }

    std::cout << "Connected to " << host << ':' << port
              << " using MensiNet protocol v" << static_cast<int>(qtcp::kProtocolVersion) << '\n';
    std::cout << "Commands:\n"
              << "  /health        Server health check\n"
              << "  /stats         Runtime statistics\n"
              << "  /file <path>   Upload a file\n"
              << "  /quit          Disconnect\n"
              << "  <text>         Broadcast a message\n";

    std::thread receiver(receiver_loop, fd);
    std::string line;
    while (g_running) {
        std::cout << "> " << std::flush;
        if (!std::getline(std::cin, line)) break;
        if (line == "/quit") {
            qtcp::send_frame(fd, MessageType::Quit, {}, next_request_id());
            break;
        }
        if (line.rfind("/file ", 0) == 0) {
            const fs::path path = line.substr(6);
            if (!send_file(fd, path)) std::cerr << "File transfer failed.\n";
            continue;
        }
        if (!line.empty() &&
            !qtcp::send_text_frame(fd, MessageType::Text, line, next_request_id())) {
            std::cerr << "Send failed.\n";
            break;
        }
    }

    g_running = false;
    ::shutdown(fd, SHUT_RDWR);
    ::close(fd);
    if (receiver.joinable()) receiver.join();
    return 0;
}
