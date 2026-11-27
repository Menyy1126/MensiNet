#include "protocol.hpp"
#include "ip_ban.hpp"
#include "text_moderation.hpp"

#include <arpa/inet.h>
#include <atomic>
#include <chrono>
#include <csignal>
#include <ctime>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <memory>
#include <mutex>
#include <netinet/in.h>
#include <sstream>
#include <string>
#include <sys/socket.h>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <unistd.h>
#include <vector>

namespace fs = std::filesystem;
using qtcp::MessageType;

namespace {
constexpr std::size_t kMaxClients = 128;
constexpr std::uint64_t kMaxFileBytes = 64ULL * 1024ULL * 1024ULL;
constexpr std::size_t kRateLimitRequests = 30;
constexpr auto kRateLimitWindow = std::chrono::seconds(10);

struct ClientState {
    int fd{-1};
    std::string peer;
    std::mutex send_mutex;
    std::atomic<bool> closing{false};
};

volatile std::sig_atomic_t g_stop_requested = 0;
int g_listen_fd = -1;
std::mutex g_clients_mutex;
std::unordered_map<int, std::shared_ptr<ClientState>> g_clients;
std::mutex g_log_mutex;

std::atomic<std::uint64_t> g_total_connections{0};
std::atomic<std::uint64_t> g_rejected_connections{0};
std::atomic<std::uint64_t> g_total_messages{0};
std::atomic<std::uint64_t> g_rate_limited_requests{0};
std::atomic<std::uint64_t> g_total_files{0};
std::atomic<std::uint64_t> g_total_file_bytes{0};
std::atomic<std::uint64_t> g_rejected_uploads{0};
const auto g_started_at = std::chrono::steady_clock::now();

void handle_signal(int) {
    g_stop_requested = 1;
    if (g_listen_fd >= 0) {
        ::close(g_listen_fd); // async-signal-safe; unblocks accept().
        g_listen_fd = -1;
    }
}

std::string timestamp_now() {
    const auto now = std::chrono::system_clock::now();
    const std::time_t t = std::chrono::system_clock::to_time_t(now);
    std::tm tm{};
    localtime_r(&t, &tm);
    std::ostringstream out;
    out << std::put_time(&tm, "%Y-%m-%d %H:%M:%S");
    return out.str();
}

void log_line(const char* level, const std::string& msg) {
    std::lock_guard<std::mutex> lock(g_log_mutex);
    std::cout << '[' << timestamp_now() << "] [" << level << "] " << msg << '\n';
}

std::string peer_string(const sockaddr_storage& addr) {
    const auto* address = reinterpret_cast<const sockaddr*>(&addr);
    const std::string ip = mensinet::ip_ban::normalize_ip(address);
    std::uint16_t port = 0;
    if (address->sa_family == AF_INET) {
        port = ntohs(reinterpret_cast<const sockaddr_in*>(&addr)->sin_port);
    } else if (address->sa_family == AF_INET6) {
        port = ntohs(reinterpret_cast<const sockaddr_in6*>(&addr)->sin6_port);
    }
    return ip.find(':') != std::string::npos
        ? "[" + ip + "]:" + std::to_string(port)
        : ip + ":" + std::to_string(port);
}

std::size_t active_client_count() {
    std::lock_guard<std::mutex> lock(g_clients_mutex);
    return g_clients.size();
}

std::vector<std::shared_ptr<ClientState>> client_states_snapshot(
    const std::shared_ptr<ClientState>& exclude = nullptr) {
    std::vector<std::shared_ptr<ClientState>> states;
    std::lock_guard<std::mutex> lock(g_clients_mutex);
    states.reserve(g_clients.size());
    for (const auto& [_, state] : g_clients) {
        if (!exclude || state != exclude) states.push_back(state);
    }
    return states;
}

bool safe_send_text(const std::shared_ptr<ClientState>& client,
                    MessageType type,
                    const std::string& text,
                    std::uint32_t request_id = 0) {
    std::lock_guard<std::mutex> lock(client->send_mutex);
    if (client->closing || client->fd < 0) return false;
    return qtcp::send_text_frame(client->fd, type, text, request_id);
}

void broadcast(MessageType type, const std::string& msg,
               const std::shared_ptr<ClientState>& exclude = nullptr) {
    // Snapshot under the registry lock, then release it before network I/O.
    // Each destination has a per-socket send mutex so frame bytes from multiple
    // producer threads cannot interleave on the same TCP stream.
    for (const auto& client : client_states_snapshot(exclude)) {
        safe_send_text(client, type, msg, 0);
    }
}

std::string build_stats() {
    const auto uptime = std::chrono::duration_cast<std::chrono::seconds>(
        std::chrono::steady_clock::now() - g_started_at).count();

    std::ostringstream out;
    out << "Server statistics\n"
        << "  protocol_version: " << static_cast<int>(qtcp::kProtocolVersion) << '\n'
        << "  active_clients: " << active_client_count() << '\n'
        << "  max_clients: " << kMaxClients << '\n'
        << "  total_connections: " << g_total_connections.load() << '\n'
        << "  rejected_connections: " << g_rejected_connections.load() << '\n'
        << "  messages_processed: " << g_total_messages.load() << '\n'
        << "  rate_limited_requests: " << g_rate_limited_requests.load() << '\n'
        << "  files_received: " << g_total_files.load() << '\n'
        << "  file_bytes_received: " << g_total_file_bytes.load() << '\n'
        << "  rejected_uploads: " << g_rejected_uploads.load() << '\n'
        << "  uptime_seconds: " << uptime;
    return out.str();
}

std::string build_health() {
    const auto uptime = std::chrono::duration_cast<std::chrono::seconds>(
        std::chrono::steady_clock::now() - g_started_at).count();
    std::ostringstream out;
    out << "status=ok"
        << " protocol=v" << static_cast<int>(qtcp::kProtocolVersion)
        << " active_clients=" << active_client_count()
        << " max_clients=" << kMaxClients
        << " uptime_seconds=" << uptime;
    return out.str();
}

std::string sanitize_filename(std::string name) {
    name = fs::path(name).filename().string();
    if (name.empty()) name = "received.bin";
    return name;
}

bool allow_request(std::deque<std::chrono::steady_clock::time_point>& requests) {
    const auto now = std::chrono::steady_clock::now();
    while (!requests.empty() && now - requests.front() > kRateLimitWindow) {
        requests.pop_front();
    }
    if (requests.size() >= kRateLimitRequests) return false;
    requests.push_back(now);
    return true;
}

std::shared_ptr<ClientState> reserve_client(int fd, const std::string& peer) {
    auto state = std::make_shared<ClientState>();
    state->fd = fd;
    state->peer = peer;

    std::lock_guard<std::mutex> lock(g_clients_mutex);
    if (g_clients.size() >= kMaxClients) return nullptr;
    g_clients.emplace(fd, state);
    return state;
}

void remove_and_close_client(const std::shared_ptr<ClientState>& client) {
    const int original_fd = client->fd;
    {
        std::lock_guard<std::mutex> lock(g_clients_mutex);
        g_clients.erase(original_fd);
    }

    std::lock_guard<std::mutex> send_lock(client->send_mutex);
    client->closing = true;
    if (client->fd >= 0) {
        ::shutdown(client->fd, SHUT_RDWR);
        ::close(client->fd);
        client->fd = -1;
    }
}

void client_worker(std::shared_ptr<ClientState> client) {
    const std::string peer = client->peer;
    log_line("INFO", "connected peer=" + peer);
    safe_send_text(client, MessageType::System,
                   "Connected to MensiNet TCP server.", 0);
    broadcast(MessageType::System, "A user joined the server.", client);

    std::ofstream receiving_file;
    fs::path receiving_path;
    std::string receiving_name;
    std::uint64_t receiving_bytes = 0;
    std::deque<std::chrono::steady_clock::time_point> recent_requests;
    mensinet::text_moderation::Filter text_filter;

    qtcp::Frame frame;
    while (!g_stop_requested && qtcp::recv_frame(client->fd, frame)) {
        switch (frame.type) {
            case MessageType::Register: {
                const auto role = qtcp::to_string(frame.payload);
                safe_send_text(client, MessageType::System,
                               role == "monitor" ? "role=monitor registered (baseline metrics are not role-separated)"
                                                   : "role=user registered",
                               frame.request_id);
                break;
            }
            case MessageType::Text: {
                if (!allow_request(recent_requests)) {
                    ++g_rate_limited_requests;
                    safe_send_text(client, MessageType::System,
                        "Rate limit exceeded: max 30 text requests per 10 seconds.",
                        frame.request_id);
                    break;
                }

                const auto text = qtcp::to_string(frame.payload);
                ++g_total_messages;

                if (text == "/stats") {
                    safe_send_text(client, MessageType::System,
                                   build_stats(), frame.request_id);
                    break;
                }
                if (text == "/health") {
                    safe_send_text(client, MessageType::System,
                                   build_health(), frame.request_id);
                    break;
                }

                const std::string moderation_category = text_filter.check(text);
                if (!moderation_category.empty()) {
                    log_line("WARN", "moderation_block peer=" + peer +
                                     " category=" + moderation_category);
                    safe_send_text(client, MessageType::System,
                                   "Message blocked by the content safety filter.",
                                   frame.request_id);
                    break;
                }

                log_line("INFO", "message peer=" + peer + " request_id=" +
                                   std::to_string(frame.request_id) + " text=\"" + text + "\"");
                broadcast(MessageType::Text, text, client);
                break;
            }
            case MessageType::FileMeta: {
                if (receiving_file) receiving_file.close();
                receiving_name = sanitize_filename(qtcp::to_string(frame.payload));
                receiving_bytes = 0;
                fs::create_directories("received_files");
                receiving_path = fs::path("received_files") / receiving_name;
                receiving_file.open(receiving_path, std::ios::binary | std::ios::trunc);
                if (!receiving_file) {
                    safe_send_text(client, MessageType::System,
                                   "Server could not create destination file.",
                                   frame.request_id);
                    receiving_name.clear();
                } else {
                    safe_send_text(client, MessageType::System,
                                   "Receiving file: " + receiving_name,
                                   frame.request_id);
                }
                break;
            }
            case MessageType::FileChunk: {
                if (!receiving_file) break;

                if (receiving_bytes + frame.payload.size() > kMaxFileBytes) {
                    receiving_file.close();
                    std::error_code ec;
                    fs::remove(receiving_path, ec);
                    receiving_name.clear();
                    receiving_bytes = 0;
                    ++g_rejected_uploads;
                    safe_send_text(client, MessageType::System,
                                   "Upload rejected: 64 MiB server file limit exceeded.",
                                   frame.request_id);
                    break;
                }

                receiving_file.write(
                    reinterpret_cast<const char*>(frame.payload.data()),
                    static_cast<std::streamsize>(frame.payload.size()));
                if (!receiving_file) {
                    safe_send_text(client, MessageType::System,
                                   "File write failed.", frame.request_id);
                } else {
                    receiving_bytes += frame.payload.size();
                    g_total_file_bytes += frame.payload.size();
                }
                break;
            }
            case MessageType::FileEnd: {
                if (receiving_file) {
                    receiving_file.close();
                    ++g_total_files;
                    log_line("INFO", "file_upload peer=" + peer + " name=" + receiving_name +
                                     " bytes=" + std::to_string(receiving_bytes) +
                                     " request_id=" + std::to_string(frame.request_id));
                    safe_send_text(client, MessageType::System,
                                   "Upload complete: " + receiving_name +
                                   " (" + std::to_string(receiving_bytes) + " bytes)",
                                   frame.request_id);
                }
                receiving_name.clear();
                receiving_bytes = 0;
                break;
            }
            case MessageType::Quit:
                goto cleanup;
            default:
                safe_send_text(client, MessageType::System,
                               "Unsupported frame type.", frame.request_id);
        }
    }

cleanup:
    if (receiving_file) receiving_file.close();
    remove_and_close_client(client);
    log_line("INFO", "disconnected peer=" + peer);
    if (!g_stop_requested) broadcast(MessageType::System, "A user left the server.");
}

void shutdown_all_clients() {
    for (const auto& client : client_states_snapshot()) {
        std::lock_guard<std::mutex> lock(client->send_mutex);
        client->closing = true;
        if (client->fd >= 0) {
            ::shutdown(client->fd, SHUT_RDWR); // wake blocked recv(); worker closes fd.
        }
    }
}
} // namespace

int main(int argc, char* argv[]) {
    std::signal(SIGINT, handle_signal);
    std::signal(SIGTERM, handle_signal);

    const int port = (argc > 1) ? std::stoi(argv[1]) : 9000;
    g_listen_fd = ::socket(AF_INET6, SOCK_STREAM, 0);
    if (g_listen_fd < 0) {
        std::perror("socket");
        return 1;
    }

    int reuse = 1;
    setsockopt(g_listen_fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));

    int dual_stack = 0;
    if (::setsockopt(g_listen_fd, IPPROTO_IPV6, IPV6_V6ONLY, &dual_stack,
                     sizeof(dual_stack)) < 0) {
        std::perror("setsockopt IPV6_V6ONLY");
        ::close(g_listen_fd);
        g_listen_fd = -1;
        return 1;
    }

    sockaddr_in6 addr{};
    addr.sin6_family = AF_INET6;
    addr.sin6_addr = in6addr_any;
    addr.sin6_port = htons(static_cast<std::uint16_t>(port));

    if (::bind(g_listen_fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) < 0) {
        std::perror("bind");
        ::close(g_listen_fd);
        g_listen_fd = -1;
        return 1;
    }
    if (::listen(g_listen_fd, SOMAXCONN) < 0) {
        std::perror("listen");
        ::close(g_listen_fd);
        g_listen_fd = -1;
        return 1;
    }

    log_line("INFO", "MensiNet server listening on [::]:" + std::to_string(port) +
                     " protocol=v" + std::to_string(qtcp::kProtocolVersion));
    std::cout << "Commands: /health, /stats, /file <path>, /quit\n";

    std::vector<std::thread> workers;
    while (!g_stop_requested) {
        sockaddr_storage client_addr{};
        socklen_t len = sizeof(client_addr);
        const int client_fd = ::accept(g_listen_fd,
                                       reinterpret_cast<sockaddr*>(&client_addr), &len);
        if (client_fd < 0) {
            if (g_stop_requested) break;
            if (errno == EINTR) continue;
            std::perror("accept");
            continue;
        }

        std::unordered_set<std::string> banned_ips;
        std::string ban_error;
        const std::string peer_ip = mensinet::ip_ban::normalize_ip(
            reinterpret_cast<const sockaddr*>(&client_addr));
        if (!mensinet::ip_ban::load_banned_ips(
                mensinet::ip_ban::configured_file_path(), banned_ips, ban_error)) {
            ++g_rejected_connections;
            log_line("ERROR", "connection_rejected peer=" + peer_ip +
                              " reason=ban_file_error detail=" + ban_error);
            ::close(client_fd);
            continue;
        }
        if (peer_ip.empty() || mensinet::ip_ban::is_banned(
                                   reinterpret_cast<const sockaddr*>(&client_addr), banned_ips)) {
            ++g_rejected_connections;
            log_line("WARN", "connection_rejected peer=" +
                             (peer_ip.empty() ? std::string("unknown") : peer_ip) +
                             (peer_ip.empty() ? " reason=invalid_peer_address" : " reason=ip_banned"));
            ::close(client_fd);
            continue;
        }

        const std::string peer = peer_string(client_addr);
        auto client = reserve_client(client_fd, peer);
        if (!client) {
            ++g_rejected_connections;
            qtcp::send_text_frame(client_fd, MessageType::System,
                                  "Server busy: maximum concurrent client limit reached.", 0);
            ::shutdown(client_fd, SHUT_RDWR);
            ::close(client_fd);
            log_line("WARN", "connection_rejected peer=" + peer + " reason=max_clients");
            continue;
        }

        ++g_total_connections;
        workers.emplace_back(client_worker, std::move(client));
    }

    log_line("INFO", "shutdown requested; draining active connections");
    shutdown_all_clients();
    for (auto& worker : workers) {
        if (worker.joinable()) worker.join();
    }

    if (g_listen_fd >= 0) {
        ::close(g_listen_fd);
        g_listen_fd = -1;
    }
    log_line("INFO", "server stopped cleanly");
    return 0;
}
