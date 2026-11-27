#pragma once

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdlib>
#include <deque>
#include <string>
#include <utility>
#include <vector>

namespace mensinet::text_moderation {

class Filter {
public:
    std::string check(const std::string& message) {
        const std::string text = lower_ascii(message);
        if (contains_any_word(text, {"sex", "porn", "pornography", "nude", "nudes",
                                     "naked", "xxx", "sexual chat"})) {
            return "sexual_content";
        }
        if (contains_threat(text)) return "threat";
        if (contains_any_word(text, {"fuck", "fucking", "shit", "bitch", "asshole",
                                     "bastard"})) {
            return "profanity";
        }
        for (const auto& term : custom_terms()) {
            if (text.find(term) != std::string::npos) return "custom_term";
        }

        const auto now = std::chrono::steady_clock::now();
        while (!recent_messages_.empty() &&
               now - recent_messages_.front().first >= std::chrono::seconds(30)) {
            recent_messages_.pop_front();
        }
        const std::string fingerprint = normalize_whitespace(text);
        if (fingerprint.empty()) return {};

        const auto repeats = std::count_if(
            recent_messages_.begin(), recent_messages_.end(),
            [&fingerprint](const auto& item) { return item.second == fingerprint; });
        recent_messages_.emplace_back(now, fingerprint);
        return repeats >= 2 ? "repeated_spam" : std::string{};
    }

private:
    static std::string lower_ascii(const std::string& value) {
        std::string result = value;
        std::transform(result.begin(), result.end(), result.begin(),
                       [](unsigned char ch) { return static_cast<char>(std::tolower(ch)); });
        return result;
    }

    static bool is_word_character(char ch) {
        const auto value = static_cast<unsigned char>(ch);
        return std::isalnum(value) || ch == '_';
    }

    static bool contains_word(const std::string& text, const std::string& term) {
        std::size_t position = 0;
        while ((position = text.find(term, position)) != std::string::npos) {
            const std::size_t end = position + term.size();
            const bool left_boundary = position == 0 || !is_word_character(text[position - 1]);
            const bool right_boundary = end == text.size() || !is_word_character(text[end]);
            if (left_boundary && right_boundary) return true;
            ++position;
        }
        return false;
    }

    static bool contains_any_word(const std::string& text,
                                  const std::vector<std::string>& terms) {
        return std::any_of(terms.begin(), terms.end(),
                           [&text](const auto& term) { return contains_word(text, term); });
    }

    static bool contains_threat(const std::string& text) {
        static const std::vector<std::string> subjects{"i'm", "i am", "i will", "i'll"};
        static const std::vector<std::string> verbs{"kill", "hurt", "shoot", "attack", "rape"};
        static const std::vector<std::string> targets{"you", "him", "her", "them"};
        for (const auto& subject : subjects) {
            for (const auto& verb : verbs) {
                for (const auto& target : targets) {
                    if (contains_word(text, subject + " " + verb + " " + target) ||
                        contains_word(text, subject + " going to " + verb + " " + target)) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    static std::string normalize_whitespace(const std::string& text) {
        std::string result;
        result.reserve(text.size());
        bool pending_space = false;
        for (const char ch : text) {
            if (std::isspace(static_cast<unsigned char>(ch))) {
                pending_space = !result.empty();
                continue;
            }
            if (pending_space) result.push_back(' ');
            result.push_back(ch);
            pending_space = false;
        }
        return result;
    }

    static const std::vector<std::string>& custom_terms() {
        static const std::vector<std::string> terms = [] {
            std::vector<std::string> result;
            const char* configured = std::getenv("MENSINET_BLOCKED_TERMS");
            if (!configured) return result;
            std::string value(configured);
            std::size_t start = 0;
            while (start <= value.size()) {
                const auto comma = value.find(',', start);
                std::string term = value.substr(start, comma == std::string::npos
                                                            ? std::string::npos
                                                            : comma - start);
                term = normalize_whitespace(lower_ascii(term));
                if (!term.empty()) result.push_back(std::move(term));
                if (comma == std::string::npos) break;
                start = comma + 1;
            }
            return result;
        }();
        return terms;
    }

    std::deque<std::pair<std::chrono::steady_clock::time_point, std::string>> recent_messages_;
};

} // namespace mensinet::text_moderation
