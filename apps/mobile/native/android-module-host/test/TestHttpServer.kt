package com.postcog.lodnarb

import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/** A web server for one test. The JDK's own is not among the classes that Android code is compiled against. */
class TestHttpServer(private val answer: (requestHeaders: Map<String, String>) -> Answer) : Closeable {
    class Answer(val status: Int, val body: ByteArray, val headers: Map<String, String> = emptyMap())

    private val socket = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
    private val failures = CopyOnWriteArrayList<Throwable>()
    val url = "http://127.0.0.1:${socket.localPort}/model.bin"

    init {
        thread(isDaemon = true) {
            while (true) {
                val client = try { socket.accept() } catch (_: java.io.IOException) { break }
                try {
                    client.use {
                        val lines = it.getInputStream().bufferedReader(Charsets.ISO_8859_1).let { r -> generateSequence { r.readLine() }.takeWhile { l -> l.isNotEmpty() }.toList() }
                        val request = lines.drop(1).associate { l -> l.substringBefore(':').trim().lowercase() to l.substringAfter(':').trim() }
                        val a = answer(request)
                        val head = (listOf("HTTP/1.1 ${a.status} Test", "Content-Length: ${a.body.size}", "Connection: close") + a.headers.map { (k, v) -> "$k: $v" })
                            .joinToString("\r\n", postfix = "\r\n\r\n")
                        it.getOutputStream().apply { write(head.toByteArray(Charsets.ISO_8859_1)); write(a.body); flush() }
                    }
                } catch (_: java.io.IOException) {
                    // The app may hang up before it has read everything.
                } catch (e: Throwable) {
                    failures.add(e)
                }
            }
        }
    }

    override fun close() {
        socket.close()
        failures.firstOrNull()?.let { throw AssertionError("the test's server failed", it) }
    }
}
