# SPDX-License-Identifier: MIT
# Builds the downloadable ABI v2.1 wrapper library liblodnarb_sdcpp_module.so
# against an external checkout/build of MIT leejet/stable-diffusion.cpp.
cmake_minimum_required(VERSION 3.22)
project(lodnarb_sdcpp_module C)

set(SDCPP_INCLUDE_DIR "" CACHE PATH "Path to stable-diffusion.cpp/include")
set(SDCPP_LIBRARY "" CACHE FILEPATH "Path to libstable-diffusion.so")

if(NOT SDCPP_INCLUDE_DIR OR NOT EXISTS "${SDCPP_INCLUDE_DIR}/stable-diffusion.h")
    message(FATAL_ERROR "Set -DSDCPP_INCLUDE_DIR=<path containing stable-diffusion.h>")
endif()

add_library(lodnarb_sdcpp_module SHARED
    lodnarb_sdcpp_module.c
)

target_include_directories(lodnarb_sdcpp_module PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/../../include"
    "${SDCPP_INCLUDE_DIR}"
)

target_compile_options(lodnarb_sdcpp_module PRIVATE
    -std=c11 -O2 -Wall -Wextra -Werror -fvisibility=hidden
)

target_link_options(lodnarb_sdcpp_module PRIVATE
    "-Wl,-z,max-page-size=16384"
)

if(SDCPP_LIBRARY)
    target_link_libraries(lodnarb_sdcpp_module PRIVATE "${SDCPP_LIBRARY}")
endif()
