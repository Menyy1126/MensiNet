#include "protocol.hpp"
#include "ip_ban.hpp"
#include "text_moderation.hpp"

#include <arpa/inet.h>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdint>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <memory>
#include <netinet/in.h>
#include <sstream>
#include <string>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unordered_map>
#include <unordered_set>
#include <unistd.h>
#include <vector>
#include <fcntl.h>

namespace fs = std::filesystem;
using qtcp::MessageType;

namespace {
constexpr std::size_t kMaxClients = 4096;
constexpr std::uint64_t kMaxFileBytes = 64ULL * 1024ULL * 1024ULL;
constexpr std::size_t kReadChunk = 64 * 1024;
constexpr std::size_t kMaxQueuedBytesPerClient = 4ULL * 1024ULL * 1024ULL;
constexpr std::size_t kRateLimitRequests = 30;
constexpr auto kRateLimitWindow = std::chrono::seconds(10);
constexpr int kMaxEvents = 256;

volatile std::sig_atomic_t g_stop_requested = 0;

enum class ClientRole { Unknown, User, Monitor };

struct Metrics {
    std::uint64_t raw_tcp_connections{0};
    std::uint64_t user_connections{0};
    std::uint64_t monitoring_connections{0};
    std::uint64_t rejected_connections{0};
    std::uint64_t messages_processed{0};
    std::uint64_t monitoring_requests{0};
    std::uint64_t user_health_checks{0};
    std::uint64_t user_stats_queries{0};
    std::uint64_t monitoring_health_checks{0};
    std::uint64_t monitoring_stats_queries{0};
    std::uint64_t rate_limited_requests{0};
    std::uint64_t files_received{0};
    std::uint64_t file_bytes_received{0};
    std::uint64_t rejected_uploads{0};
    std::uint64_t backpressure_disconnects{0};
    std::uint64_t peak_active_clients{0};
};

struct Client {
    int fd{-1};
    std::string peer;
    ClientRole role{ClientRole::Unknown};
    std::vector<std::uint8_t> input;
    std::deque<std::vector<std::uint8_t>> output;
    std::size_t output_offset{0};
    std::size_t queued_bytes{0};
    std::deque<std::chrono::steady_clock::time_point> recent_requests;
    mensinet::text_moderation::Filter text_filter;

    std::ofstream receiving_file;
    fs::path receiving_path;
    std::string receiving_name;
    std::uint64_t receiving_bytes{0};
};

int g_epoll_fd = -1;
int g_listen_fd = -1;
std::unordered_map<int, std::unique_ptr<Client>> g_clients;
Metrics g_metrics;
const auto g_started_at = std::chrono::steady_clock::now();

void broadcast_text(MessageType type, const std::string& text, int exclude_fd = -1);

void handle_signal(int) {
    g_stop_requested = 1;
}

std::string timestamp_now() {
    const auto now = std::chrono::system_clock::now();
    const auto time = std::chrono::system_clock::to_time_t(now);
    std::tm tm{};
    localtime_r(&time, &tm);
    std::ostringstream out;
    out << std::put_time(&tm, "%Y-%m-%d %H:%M:%S");
    return out.str();
}

void log_line(const std::string& level, const std::string& message) {
    std::cout << '[' << timestamp_now() << "] [" << level << "] " << message << '\n';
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
        ? '[' + ip + "]:" + std::to_string(port)
        : ip + ':' + std::to_string(port);
}

std::string sanitize_filename(std::string name) {
    name = fs::path(name).filename().string();
    if (name.empty()) name = "received.bin";
    return name;
}

bool allow_request(Client& client) {
    const auto now = std::chrono::steady_clock::now();
    while (!client.recent_requests.empty() &&
           now - client.recent_requests.front() > kRateLimitWindow) {
        client.recent_requests.pop_front();
    }
    if (client.recent_requests.size() >= kRateLimitRequests) return false;
    client.recent_requests.push_back(now);
    return true;
}

std::size_t active_user_clients() {
    std::size_t count = 0;
    for (const auto& [_, client] : g_clients) {
        if (client->role == ClientRole::User) ++count;
    }
    return count;
}

std::size_t active_monitoring_clients() {
    std::size_t count = 0;
    for (const auto& [_, client] : g_clients) {
        if (client->role == ClientRole::Monitor) ++count;
    }
    return count;
}

bool classify_client(Client& client, ClientRole role) {
    if (client.role != ClientRole::Unknown) return client.role == role;
    client.role = role;
    if (role == ClientRole::Monitor) {
        ++g_metrics.monitoring_connections;
        log_line("INFO", "role_registered peer=" + client.peer + " role=monitor");
        return true;
    }

    ++g_metrics.user_connections;
    const auto active = static_cast<std::uint64_t>(active_user_clients());
    if (active > g_metrics.peak_active_clients) g_metrics.peak_active_clients = active;
    log_line("INFO", "role_registered peer=" + client.peer + " role=user");
    broadcast_text(MessageType::System, "A user joined the server.", client.fd);
    return true;
}

std::string build_health() {
    const auto uptime = std::chrono::duration_cast<std::chrono::seconds>(
        std::chrono::steady_clock::now() - g_started_at).count();
    std::ostringstream out;
    out << "status=ok"
        << " protocol=v" << static_cast<int>(qtcp::kProtocolVersion)
        << " io_model=epoll"
        << " active_clients=" << active_user_clients()
        << " active_monitoring_clients=" << active_monitoring_clients()
        << " active_tcp_connections=" << g_clients.size()
        << " max_clients=" << kMaxClients
        << " uptime_seconds=" << uptime;
    return out.str();
}

std::string build_stats() {
    const auto uptime = std::chrono::duration_cast<std::chrono::seconds>(
        std::chrono::steady_clock::now() - g_started_at).count();
    std::ostringstream out;
    out << "Server statistics\n"
        << "  protocol_version: " << static_cast<int>(qtcp::kProtocolVersion) << '\n'
        << "  io_model: epoll_nonblocking\n"
        << "  active_clients: " << active_user_clients() << '\n'
        << "  active_monitoring_clients: " << active_monitoring_clients() << '\n'
        << "  active_tcp_connections: " << g_clients.size() << '\n'
        << "  max_clients: " << kMaxClients << '\n'
        << "  total_connections: " << g_metrics.user_connections << '\n'
        << "  raw_tcp_connections: " << g_metrics.raw_tcp_connections << '\n'
        << "  monitoring_connections: " << g_metrics.monitoring_connections << '\n'
        << "  peak_active_clients: " << g_metrics.peak_active_clients << '\n'
        << "  rejected_connections: " << g_metrics.rejected_connections << '\n'
        << "  messages_processed: " << g_metrics.messages_processed << '\n'
        << "  monitoring_requests: " << g_metrics.monitoring_requests << '\n'
        << "  user_health_checks: " << g_metrics.user_health_checks << '\n'
        << "  user_stats_queries: " << g_metrics.user_stats_queries << '\n'
        << "  monitoring_health_checks: " << g_metrics.monitoring_health_checks << '\n'
        << "  monitoring_stats_queries: " << g_metrics.monitoring_stats_queries << '\n'
        << "  health_checks: " << (g_metrics.user_health_checks + g_metrics.monitoring_health_checks) << '\n'
        << "  stats_queries: " << (g_metrics.user_stats_queries + g_metrics.monitoring_stats_queries) << '\n'
        << "  rate_limited_requests: " << g_metrics.rate_limited_requests << '\n'
        << "  files_received: " << g_metrics.files_received << '\n'
        << "  file_bytes_received: " << g_metrics.file_bytes_received << '\n'
        << "  rejected_uploads: " << g_metrics.rejected_uploads << '\n'
        << "  backpressure_disconnects: " << g_metrics.backpressure_disconnects << '\n'
        << "  uptime_seconds: " << uptime;
    return out.str();
}

bool update_interest(Client& client) {
    epoll_event ev{};
    ev.data.fd = client.fd;
    ev.events = EPOLLIN | EPOLLRDHUP | EPOLLERR;
    if (!client.output.empty()) ev.events |= EPOLLOUT;
    return ::epoll_ctl(g_epoll_fd, EPOLL_CTL_MOD, client.fd, &ev) == 0;
}

bool queue_wire(Client& client, std::vector<std::uint8_t> wire) {
    if (wire.empty()) return false;
    if (client.queued_bytes + wire.size() > kMaxQueuedBytesPerClient) {
        ++g_metrics.backpressure_disconnects;
        log_line("WARN", "slow_consumer peer=" + client.peer +
                         " queued_bytes=" + std::to_string(client.queued_bytes));
        return false;
    }
    client.queued_bytes += wire.size();
    client.output.push_back(std::move(wire));
    return update_interest(client);
}

bool queue_text(Client& client, MessageType type, const std::string& text,
                std::uint32_t request_id = 0) {
    return queue_wire(client, qtcp::encode_text_frame(type, text, request_id));
}

void cleanup_partial_upload(Client& client) {
    if (client.receiving_file.is_open()) client.receiving_file.close();
    if (!client.receiving_name.empty() && !client.receiving_path.empty()) {
        std::error_code ec;
        fs::remove(client.receiving_path, ec);
    }
    client.receiving_name.clear();
    client.receiving_path.clear();
    client.receiving_bytes = 0;
}

void close_client(int fd, bool announce = true) {
    auto it = g_clients.find(fd);
    if (it == g_clients.end()) return;
    const std::string peer = it->second->peer;
    const ClientRole role = it->second->role;
    cleanup_partial_upload(*it->second);
    ::epoll_ctl(g_epoll_fd, EPOLL_CTL_DEL, fd, nullptr);
    ::shutdown(fd, SHUT_RDWR);
    ::close(fd);
    g_clients.erase(it);
    log_line("INFO", "disconnected peer=" + peer);

    if (announce && role == ClientRole::User && !g_stop_requested) {
        const auto wire = qtcp::encode_text_frame(MessageType::System, "A user left the server.", 0);
        std::vector<int> slow;
        for (auto& [other_fd, client] : g_clients) {
            if (!queue_wire(*client, wire)) slow.push_back(other_fd);
        }
        for (int slow_fd : slow) close_client(slow_fd, false);
    }
}

void broadcast_text(MessageType type, const std::string& text, int exclude_fd) {
    const auto wire = qtcp::encode_text_frame(type, text, 0);
    std::vector<int> slow;
    for (auto& [fd, client] : g_clients) {
        if (fd == exclude_fd) continue;
        if (!queue_wire(*client, wire)) slow.push_back(fd);
    }
    for (int fd : slow) close_client(fd, false);
}

bool flush_output(Client& client) {
    while (!client.output.empty()) {
        auto& buffer = client.output.front();
        const auto remaining = buffer.size() - client.output_offset;
        const auto n = ::send(client.fd, buffer.data() + client.output_offset,
                              remaining, MSG_NOSIGNAL);
        if (n > 0) {
            client.output_offset += static_cast<std::size_t>(n);
            client.queued_bytes -= static_cast<std::size_t>(n);
            if (client.output_offset == buffer.size()) {
                client.output.pop_front();
                client.output_offset = 0;
            }
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
        return false;
    }
    return update_interest(client);
}

bool process_frame(Client& client, const qtcp::Frame& frame) {
    switch (frame.type) {
        case MessageType::Register: {
            const auto role = qtcp::to_string(frame.payload);
            if (role == "monitor") {
                if (!classify_client(client, ClientRole::Monitor)) return false;
                return queue_text(client, MessageType::System,
                                  "role=monitor registered", frame.request_id);
            }
            if (role == "user") {
                if (!classify_client(client, ClientRole::User)) return false;
                return queue_text(client, MessageType::System,
                                  "role=user registered", frame.request_id);
            }
            return queue_text(client, MessageType::System,
                              "Invalid role; expected user or monitor.", frame.request_id);
        }

        case MessageType::Text: {
            if (client.role == ClientRole::Unknown && !classify_client(client, ClientRole::User)) {
                return false;
            }
            if (!allow_request(client)) {
                ++g_metrics.rate_limited_requests;
                return queue_text(client, MessageType::System,
                    "Rate limit exceeded: max 30 text requests per 10 seconds.",
                    frame.request_id);
            }

            const auto text = qtcp::to_string(frame.payload);
            if (client.role == ClientRole::Monitor) ++g_metrics.monitoring_requests;
            else ++g_metrics.messages_processed;

            if (text == "/stats") {
                if (client.role == ClientRole::Monitor) ++g_metrics.monitoring_stats_queries;
                else ++g_metrics.user_stats_queries;
                return queue_text(client, MessageType::System, build_stats(), frame.request_id);
            }
            if (text == "/health") {
                if (client.role == ClientRole::Monitor) ++g_metrics.monitoring_health_checks;
                else ++g_metrics.user_health_checks;
                return queue_text(client, MessageType::System, build_health(), frame.request_id);
            }

            if (client.role == ClientRole::Monitor) {
                return queue_text(client, MessageType::System,
                                  "Monitoring connections may only request /health or /stats.",
                                  frame.request_id);
            }

            const std::string moderation_category = client.text_filter.check(text);
            if (!moderation_category.empty()) {
                log_line("WARN", "moderation_block peer=" + client.peer +
                                 " category=" + moderation_category);
                return queue_text(client, MessageType::System,
                                  "Message blocked by the content safety filter.",
                                  frame.request_id);
            }

            log_line("INFO", "message peer=" + client.peer +
                             " request_id=" + std::to_string(frame.request_id) +
                             " text=\"" + text + "\"");
            broadcast_text(MessageType::Text, text, client.fd);
            return true;
        }

        case MessageType::FileMeta: {
            if (client.role == ClientRole::Unknown && !classify_client(client, ClientRole::User)) return false;
            if (client.role == ClientRole::Monitor) return false;
            cleanup_partial_upload(client);
            client.receiving_name = sanitize_filename(qtcp::to_string(frame.payload));
            fs::create_directories("received_files");
            client.receiving_path = fs::path("received_files") / client.receiving_name;
            client.receiving_file.open(client.receiving_path, std::ios::binary | std::ios::trunc);
            if (!client.receiving_file) {
                client.receiving_name.clear();
                client.receiving_path.clear();
                return queue_text(client, MessageType::System,
                                  "Server could not create destination file.", frame.request_id);
            }
            return queue_text(client, MessageType::System,
                              "Receiving file: " + client.receiving_name, frame.request_id);
        }

        case MessageType::FileChunk: {
            if (client.role == ClientRole::Monitor) return false;
            if (client.role == ClientRole::Unknown && !classify_client(client, ClientRole::User)) return false;
            if (!client.receiving_file) return true;
            if (client.receiving_bytes + frame.payload.size() > kMaxFileBytes) {
                cleanup_partial_upload(client);
                ++g_metrics.rejected_uploads;
                return queue_text(client, MessageType::System,
                                  "Upload rejected: 64 MiB server file limit exceeded.",
                                  frame.request_id);
            }
            client.receiving_file.write(
                reinterpret_cast<const char*>(frame.payload.data()),
                static_cast<std::streamsize>(frame.payload.size()));
            if (!client.receiving_file) {
                cleanup_partial_upload(client);
                return queue_text(client, MessageType::System,
                                  "File write failed.", frame.request_id);
            }
            client.receiving_bytes += frame.payload.size();
            g_metrics.file_bytes_received += frame.payload.size();
            return true;
        }

        case MessageType::FileEnd: {
            if (client.role == ClientRole::Monitor) return false;
            if (client.role == ClientRole::Unknown && !classify_client(client, ClientRole::User)) return false;
            if (client.receiving_file) {
                client.receiving_file.close();
                ++g_metrics.files_received;
                log_line("INFO", "file_upload peer=" + client.peer +
                                 " name=" + client.receiving_name +
                                 " bytes=" + std::to_string(client.receiving_bytes) +
                                 " request_id=" + std::to_string(frame.request_id));
                const auto message = "Upload complete: " + client.receiving_name +
                                     " (" + std::to_string(client.receiving_bytes) + " bytes)";
                client.receiving_name.clear();
                client.receiving_path.clear();
                client.receiving_bytes = 0;
                return queue_text(client, MessageType::System, message, frame.request_id);
            }
            return true;
        }

        case MessageType::Quit:
            return false;

        default:
            return queue_text(client, MessageType::System,
                              "Unsupported frame type.", frame.request_id);
    }
}

bool read_ready(Client& client, bool& peer_closed) {
    std::uint8_t temp[kReadChunk];
    while (true) {
        const auto n = ::recv(client.fd, temp, sizeof(temp), 0);
        if (n > 0) {
            client.input.insert(client.input.end(), temp, temp + n);
            if (client.input.size() > static_cast<std::size_t>(qtcp::kMaxPayload) +
                                      qtcp::kHeaderSize + kReadChunk) {
                log_line("WARN", "input_buffer_limit peer=" + client.peer);
                return false;
            }
            continue;
        }
        if (n == 0) {
            peer_closed = true;
            break;
        }
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
        return false;
    }

    while (true) {
        qtcp::Frame frame;
        const auto result = qtcp::try_extract_frame(client.input, frame);
        if (result == qtcp::ParseResult::NeedMore) break;
        if (result == qtcp::ParseResult::Invalid) {
            log_line("WARN", "invalid_frame peer=" + client.peer);
            return false;
        }
        if (!process_frame(client, frame)) return false;
    }
    return true;
}

void accept_ready() {
    while (true) {
        sockaddr_storage addr{};
        socklen_t addr_len = sizeof(addr);
        const int fd = ::accept4(g_listen_fd, reinterpret_cast<sockaddr*>(&addr), &addr_len,
                                 SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (fd < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return;
            log_line("ERROR", std::string("accept failed: ") + std::strerror(errno));
            return;
        }
        std::unordered_set<std::string> banned_ips;
        std::string ban_error;
        const std::string peer_ip = mensinet::ip_ban::normalize_ip(
            reinterpret_cast<const sockaddr*>(&addr));
        if (!mensinet::ip_ban::load_banned_ips(
                mensinet::ip_ban::configured_file_path(), banned_ips, ban_error)) {
            ++g_metrics.rejected_connections;
            log_line("ERROR", "connection_rejected peer=" + peer_ip +
                              " reason=ban_file_error detail=" + ban_error);
            ::close(fd);
            continue;
        }
        if (peer_ip.empty() || mensinet::ip_ban::is_banned(
                                   reinterpret_cast<const sockaddr*>(&addr), banned_ips)) {
            ++g_metrics.rejected_connections;
            log_line("WARN", "connection_rejected peer=" +
                             (peer_ip.empty() ? std::string("unknown") : peer_ip) +
                             (peer_ip.empty() ? " reason=invalid_peer_address" : " reason=ip_banned"));
            ::close(fd);
            continue;
        }
        if (g_clients.size() >= kMaxClients) {
            ++g_metrics.rejected_connections;
            ::close(fd);
            continue;
        }

        auto client = std::make_unique<Client>();
        client->fd = fd;
        client->peer = peer_string(addr);
        client->input.reserve(kReadChunk);
        const std::string peer = client->peer;

        epoll_event ev{};
        ev.data.fd = fd;
        ev.events = EPOLLIN | EPOLLRDHUP | EPOLLERR;
        if (::epoll_ctl(g_epoll_fd, EPOLL_CTL_ADD, fd, &ev) < 0) {
            ::close(fd);
            continue;
        }

        auto [it, inserted] = g_clients.emplace(fd, std::move(client));
        if (!inserted) {
            ::epoll_ctl(g_epoll_fd, EPOLL_CTL_DEL, fd, nullptr);
            ::close(fd);
            continue;
        }
        ++g_metrics.raw_tcp_connections;
        log_line("INFO", "connected peer=" + peer + " io=epoll role=unclassified");
        if (!queue_text(*it->second, MessageType::System,
                        "Connected to MensiNet epoll server as " + peer +
                        "; register role=user or role=monitor", 0)) {
            close_client(fd, false);
            continue;
        }
    }
}

int create_listener(int port) {
    const int fd = ::socket(AF_INET6, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;

    int reuse = 1;
    ::setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
    int dual_stack = 0;
    if (::setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &dual_stack, sizeof(dual_stack)) < 0) {
        ::close(fd);
        return -1;
    }

    sockaddr_in6 addr{};
    addr.sin6_family = AF_INET6;
    addr.sin6_addr = in6addr_any;
    addr.sin6_port = htons(static_cast<std::uint16_t>(port));

    if (::bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) < 0 ||
        ::listen(fd, SOMAXCONN) < 0) {
        ::close(fd);
        return -1;
    }
    return fd;
}

} // namespace

int main(int argc, char* argv[]) {
    std::signal(SIGINT, handle_signal);
    std::signal(SIGTERM, handle_signal);

    const int port = (argc > 1) ? std::stoi(argv[1]) : 9000;
    g_listen_fd = create_listener(port);
    if (g_listen_fd < 0) {
        std::perror("create_listener");
        return 1;
    }

    g_epoll_fd = ::epoll_create1(EPOLL_CLOEXEC);
    if (g_epoll_fd < 0) {
        std::perror("epoll_create1");
        ::close(g_listen_fd);
        return 1;
    }

    epoll_event listener_event{};
    listener_event.data.fd = g_listen_fd;
    listener_event.events = EPOLLIN | EPOLLERR;
    if (::epoll_ctl(g_epoll_fd, EPOLL_CTL_ADD, g_listen_fd, &listener_event) < 0) {
        std::perror("epoll_ctl");
        ::close(g_epoll_fd);
        ::close(g_listen_fd);
        return 1;
    }

    log_line("INFO", "MensiNet epoll server listening on [::]:" +
                     std::to_string(port) + " protocol=v" +
                     std::to_string(qtcp::kProtocolVersion) +
                     " max_clients=" + std::to_string(kMaxClients));

    std::vector<epoll_event> events(kMaxEvents);
    while (!g_stop_requested) {
        const int ready = ::epoll_wait(g_epoll_fd, events.data(),
                                       static_cast<int>(events.size()), 500);
        if (ready < 0) {
            if (errno == EINTR) continue;
            std::perror("epoll_wait");
            break;
        }

        for (int i = 0; i < ready; ++i) {
            const int fd = events[i].data.fd;
            const std::uint32_t flags = events[i].events;
            if (fd == g_listen_fd) {
                if (flags & EPOLLIN) accept_ready();
                continue;
            }

            auto it = g_clients.find(fd);
            if (it == g_clients.end()) continue;

            bool ok = true;
            bool peer_closed = false;
            if (flags & EPOLLERR) ok = false;
            if (ok && (flags & EPOLLIN)) ok = read_ready(*it->second, peer_closed);
            if (flags & (EPOLLHUP | EPOLLRDHUP)) peer_closed = true;

            it = g_clients.find(fd);
            if (ok && !peer_closed && it != g_clients.end() && (flags & EPOLLOUT)) {
                ok = flush_output(*it->second);
            }
            if (!ok || peer_closed) close_client(fd);
        }
    }

    log_line("INFO", "shutdown requested; closing listener and active clients");
    if (g_listen_fd >= 0) {
        ::epoll_ctl(g_epoll_fd, EPOLL_CTL_DEL, g_listen_fd, nullptr);
        ::close(g_listen_fd);
        g_listen_fd = -1;
    }

    std::vector<int> fds;
    fds.reserve(g_clients.size());
    for (const auto& [fd, _] : g_clients) fds.push_back(fd);
    for (int fd : fds) close_client(fd, false);

    if (g_epoll_fd >= 0) ::close(g_epoll_fd);
    log_line("INFO", "MensiNet epoll server stopped cleanly");
    return 0;
}
