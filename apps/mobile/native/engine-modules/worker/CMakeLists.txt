cmake_minimum_required(VERSION 3.18)
project(lodnarb_module_worker C)

set(CMAKE_C_STANDARD 99)
set(CMAKE_C_STANDARD_REQUIRED ON)

add_executable(lodnarb_module_worker lodnarb_module_worker.c)
target_include_directories(lodnarb_module_worker PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/../include
  ${CMAKE_CURRENT_SOURCE_DIR}
)
target_compile_options(lodnarb_module_worker PRIVATE -O2 -Wall -Wextra -Werror)
target_link_libraries(lodnarb_module_worker PRIVATE dl pthread)

if(ANDROID)
  target_link_options(lodnarb_module_worker PRIVATE -Wl,-z,max-page-size=16384 -pie)
  set_target_properties(lodnarb_module_worker PROPERTIES
    OUTPUT_NAME "liblodnarb_module_worker.so"
    PREFIX ""
    SUFFIX ""
  )
endif()
