// Replaces tools/server/main.cpp of llama.cpp (scripts/build-vulkan-engine.js).
#include <cstdlib>

#ifndef _WIN32
#include <chrono>
#include <thread>
#include <unistd.h>
#endif

int llama_server(int argc, char ** argv);

// LODNARB starts this program and names its own process. Android gives an orphan another parent; a
// server that nobody can reach any more must not keep the model in memory.
static void end_with_parent() {
#ifndef _WIN32
    const char * named = std::getenv("LODNARB_PARENT_PID");
    const int parent = named ? std::atoi(named) : 0;
    if (parent <= 0) {
        return;
    }
    std::thread([parent] {
        while (getppid() == parent) {
            std::this_thread::sleep_for(std::chrono::seconds(1));
        }
        _exit(0);
    }).detach();
#endif
}

int main(int argc, char ** argv) {
    end_with_parent();
    return llama_server(argc, argv);
}
