# MensiNet Interview Notes

## 1. Why did you keep both threaded and epoll servers?

The threaded implementation is a simple correctness-first baseline. The epoll implementation demonstrates how the same protocol can evolve when connection concurrency becomes more important. Keeping both makes the trade-off measurable and explainable.

## 2. Why does TCP need framing?

TCP provides an ordered byte stream, not message boundaries. One send can arrive across several reads, and several sends can be combined into one read. MensiNet therefore prepends a fixed-size header containing payload length, protocol version, message type and request ID.

## 3. What changes with non-blocking sockets?

`recv()` and `send()` are no longer allowed to wait for progress. When they would block, they return `EAGAIN/EWOULDBLOCK`. The server stores partial input/output state and continues when epoll reports readiness again.

## 4. What does epoll improve?

It avoids creating one sleeping network thread per mostly-idle connection. A small number of event-loop threads can monitor many file descriptors and process only ready sockets.

Do not claim that epoll automatically makes every workload faster. CPU-heavy handlers and blocking disk/storage calls can still stall an event loop.

## 5. What backpressure issue did you address?

A server can produce data faster than a client consumes it. Without a limit, per-client outbound queues could grow without bound. MensiNet caps queued bytes and disconnects a slow consumer that crosses the configured limit.

## 6. What epoll edge case did you fix?

A peer can send its final frames and then close/half-close. An event may contain both readable data and `EPOLLRDHUP`. Closing immediately on the hangup flag can discard final unread bytes. The implementation drains readable bytes first, parses complete frames, and then cleans up the connection.

## 7. Why is the dashboard a separate Node.js service?

Browsers speak HTTP naturally, while the core intentionally demonstrates a custom binary TCP protocol. The Node service acts as a protocol adapter/control plane and keeps browser concerns out of the systems core.

## 8. What would you change for production?

- authentication/authorization
- TLS
- durable/object storage
- external metrics/log aggregation
- bounded worker pool for blocking or CPU-heavy tasks
- stronger protocol compatibility/negotiation
- automated failure and load testing
- multi-instance connection draining

## 9. What should you never overclaim?

Do not claim thousands of production-ready clients merely because the admission limit is 4096. Distinguish **configured capacity** from **measured benchmark capacity** and reproduce any performance number under documented test conditions before using it on a resume.
