cmake_minimum_required(VERSION 3.16)
project(MensiNet LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

enable_testing()

option(ENABLE_SANITIZERS "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)

function(mensinet_harden target)
    target_compile_options(${target} PRIVATE -Wall -Wextra -Wpedantic)
    if(ENABLE_SANITIZERS AND CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        target_compile_options(${target} PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
        target_link_options(${target} PRIVATE -fsanitize=address,undefined)
    endif()
endfunction()

add_library(protocol src/protocol.cpp)
target_include_directories(protocol PUBLIC include)
mensinet_harden(protocol)

add_library(ip_ban src/ip_ban.cpp)
target_include_directories(ip_ban PUBLIC include)
mensinet_harden(ip_ban)

add_executable(tcp_server src/server.cpp)
target_link_libraries(tcp_server PRIVATE protocol ip_ban pthread)
mensinet_harden(tcp_server)

add_executable(tcp_server_epoll src/epoll_server.cpp)
target_link_libraries(tcp_server_epoll PRIVATE protocol ip_ban pthread)
mensinet_harden(tcp_server_epoll)

add_executable(tcp_client src/client.cpp)
target_link_libraries(tcp_client PRIVATE protocol pthread)
mensinet_harden(tcp_client)

add_executable(stress_client src/stress_client.cpp)
target_link_libraries(stress_client PRIVATE protocol pthread)
mensinet_harden(stress_client)

add_executable(protocol_tests tests/protocol_test.cpp)
target_link_libraries(protocol_tests PRIVATE protocol pthread)
mensinet_harden(protocol_tests)
add_test(NAME protocol_round_trip COMMAND protocol_tests)

add_executable(ip_ban_tests tests/ip_ban_test.cpp)
target_link_libraries(ip_ban_tests PRIVATE ip_ban)
mensinet_harden(ip_ban_tests)
add_test(NAME ip_ban_enforcement COMMAND ip_ban_tests)

add_executable(text_moderation_tests tests/text_moderation_test.cpp)
target_include_directories(text_moderation_tests PRIVATE include)
mensinet_harden(text_moderation_tests)
add_test(NAME text_moderation COMMAND text_moderation_tests)

if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(protocol_tests PRIVATE -UNDEBUG)
    target_compile_options(ip_ban_tests PRIVATE -UNDEBUG)
    target_compile_options(text_moderation_tests PRIVATE -UNDEBUG)
endif()
