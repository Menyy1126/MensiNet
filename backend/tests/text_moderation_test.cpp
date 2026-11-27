#include "text_moderation.hpp"

#include <cassert>
#include <cstdlib>
#include <iostream>

int main() {
    assert(::setenv("MENSINET_BLOCKED_TERMS", "custom phrase", 1) == 0);
    mensinet::text_moderation::Filter filter;
    assert(filter.check("You are naked") == "sexual_content");
    assert(filter.check("I'm going to hurt you") == "threat");
    assert(filter.check("That was fucking rude") == "profanity");
    assert(filter.check("Classical music is great").empty());
    assert(filter.check("A custom phrase is blocked") == "custom_term");

    mensinet::text_moderation::Filter spam_filter;
    assert(spam_filter.check("same   message").empty());
    assert(spam_filter.check("same message").empty());
    assert(spam_filter.check("same message") == "repeated_spam");

    std::cout << "Text moderation tests passed\n";
}
