#include "protocol.hpp"

#include <arpa/inet.h>
#include <atomic>
#include <chrono>
#include <iostream>
#include <mutex>
#include <netinet/in.h>
#include <string>
#include <sys/socket.h>
#include <thread>
#include <unistd.h>
#include <vector>

namespace {
struct Result {
    std::atomic<int> success{0};
    std::atomic<int> failed{0};
    std::atomic<long long> total_latency_us{0};
};

int connect_to(const std::string& host, int port) {
    const int fd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<std::uint16_t>(port));
    if (::inet_pton(AF_INET, host.c_str(), &addr.sin_addr) != 1 ||
        ::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) < 0) {
        ::close(fd);
        return -1;
    }
    return fd;
}

void run_one(const std::string& host, int port, std::uint32_t request_id, Result& result) {
    const auto started = std::chrono::steady_clock::now();
    const int fd = connect_to(host, port);
    if (fd < 0) {
        ++result.failed;
        return;
    }

    // Mark the connection as user traffic before issuing the health request.
    // This keeps stress/load traffic visible in user-side connection metrics.
    if (!qtcp::send_text_frame(fd, qtcp::MessageType::Register, "user", 0)) {
        ++result.failed;
        ::close(fd);
        return;
    }

    // Correlation IDs let us ignore unrelated registration/join frames until
    // the matching health response arrives.
    if (!qtcp::send_text_frame(fd, qtcp::MessageType::Text, "/health", request_id)) {
        ++result.failed;
        ::close(fd);
        return;
    }

    qtcp::Frame response;
    bool matched = false;
    for (int attempt = 0; attempt < 64; ++attempt) {
        if (!qtcp::recv_frame(fd, response)) break;
        if (response.request_id == request_id) {
            matched = true;
            break;
        }
    }
    if (!matched) {
        ++result.failed;
        ::close(fd);
        return;
    }

    qtcp::send_frame(fd, qtcp::MessageType::Quit, {}, request_id);
    ::shutdown(fd, SHUT_RDWR);
    ::close(fd);

    const auto elapsed = std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::steady_clock::now() - started).count();
    result.total_latency_us += elapsed;
    ++result.success;
}
} // namespace

int main(int argc, char* argv[]) {
    if (argc < 2) {
        std::cerr << "Usage: " << argv[0] << " <server_ip> [port] [concurrent_clients]\n";
        return 1;
    }

    const std::string host = argv[1];
    const int port = (argc > 2) ? std::stoi(argv[2]) : 9000;
    const int clients = (argc > 3) ? std::stoi(argv[3]) : 25;
    if (clients <= 0 || clients > 500) {
        std::cerr << "concurrent_clients must be between 1 and 500\n";
        return 1;
    }

    Result result;
    const auto started = std::chrono::steady_clock::now();
    std::vector<std::thread> threads;
    threads.reserve(static_cast<std::size_t>(clients));
    for (int i = 0; i < clients; ++i) {
        threads.emplace_back(run_one, host, port,
                             static_cast<std::uint32_t>(i + 1), std::ref(result));
    }
    for (auto& t : threads) t.join();

    const auto wall_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - started).count();
    const int ok = result.success.load();
    const double avg_ms = ok == 0 ? 0.0
        : static_cast<double>(result.total_latency_us.load()) / 1000.0 / ok;

    std::cout << "MensiNet concurrent health-check stress test\n"
              << "  requested_clients: " << clients << '\n'
              << "  successful: " << ok << '\n'
              << "  failed: " << result.failed.load() << '\n'
              << "  average_end_to_end_latency_ms: " << avg_ms << '\n'
              << "  wall_time_ms: " << wall_ms << '\n';
    return result.failed.load() == 0 ? 0 : 2;
}
