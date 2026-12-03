package com.postcog.lodnarb

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import fi.iki.elonen.NanoHTTPD
import java.io.File
import java.io.FileOutputStream
import java.math.BigInteger
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.KeyFactory
import java.security.Signature
import java.security.interfaces.RSAPublicKey
import java.security.spec.RSAPublicKeySpec
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Native half of "Sign in with ChatGPT" (`lib/native/chatgpt-auth.ts`). Four primitives, no
 * flow logic — the OAuth flow, its validation and every decision live in TypeScript:
 *
 * - the loopback callback listener for ONE active sign-in transaction ([LodnarbOAuthCallbackServer]);
 * - this installation's host id (`urn:uuid:<v4>`, in `noBackupFilesDir`);
 * - RS256 signature verification against a JWK's `n`/`e` (`java.security`, no dependency);
 * - the Keystore-backed secret store ([LodnarbSecretStore]).
 *
 * Nothing here logs a parameter, a token or secret JSON. Errors cross the bridge as a class
 * name or a fixed reason, passed through [LodnarbSecretRedaction] when they carry text.
 */
class LodnarbChatGptAuthModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LodnarbChatGptAuth"

    private class Outcome(val status: String, val params: Map<String, String>?)

    private class Transaction(val id: String, val server: LodnarbOAuthCallbackServer) {
        val result = CompletableFuture<Outcome>()
        @Volatile var timeout: ScheduledFuture<*>? = null
    }

    private val scheduler = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "lodnarb-oauth").apply { isDaemon = true } }
    /** Serializes host-id and secret-store work off the JS thread. */
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "lodnarb-secrets").apply { isDaemon = true } }
    private val secrets by lazy { LodnarbSecretStore(reactApplicationContext) }
    private val txLock = Any()
    private var current: Transaction? = null

    // ---------------------------------------------------------------------
    // Loopback callback listener
    // ---------------------------------------------------------------------

    private fun finish(tx: Transaction, outcome: Outcome) {
        if (!tx.result.complete(outcome)) return
        tx.timeout?.cancel(false)
        // Let the browser receive its page before the socket closes.
        val delay = if (outcome.status == "callback") 1500L else 0L
        scheduler.schedule(Runnable { runCatching { tx.server.stop() } }, delay, TimeUnit.MILLISECONDS)
    }

    @ReactMethod
    fun startCallbackListener(txId: String, expectedState: String, timeoutMs: Double, promise: Promise) {
        if (txId.isEmpty() || txId.length > 128 || expectedState.length < 16 || expectedState.length > 512) {
            promise.reject("OAUTH_LISTENER_ARGS", "invalid listener arguments")
            return
        }
        val timeout = timeoutMs.toLong().coerceIn(1_000L, 30L * 60_000L)
        try {
            synchronized(txLock) {
                // One active transaction: a new one supersedes the previous.
                current?.let { finish(it, Outcome("superseded", null)) }
                current = null
                lateinit var tx: Transaction
                val server = LodnarbOAuthCallbackServer(expectedState) { params -> finish(tx, Outcome("callback", params)) }
                tx = Transaction(txId, server)
                server.start(NanoHTTPD.SOCKET_READ_TIMEOUT, true)
                tx.timeout = scheduler.schedule(Runnable { finish(tx, Outcome("timeout", null)) }, timeout, TimeUnit.MILLISECONDS)
                current = tx
                val result = Arguments.createMap()
                result.putInt("port", server.listeningPort)
                promise.resolve(result)
            }
        } catch (e: Exception) {
            promise.reject("OAUTH_LISTENER_START", LodnarbSecretRedaction.redactSecrets(e.javaClass.simpleName))
        }
    }

    /** Resolves when the transaction ends: callback, timeout, cancelled or superseded. */
    @ReactMethod
    fun awaitCallback(txId: String, promise: Promise) {
        val tx = synchronized(txLock) { current?.takeIf { it.id == txId } }
        if (tx == null) {
            promise.resolve(Arguments.createMap().apply { putString("status", "unknown_transaction") })
            return
        }
        tx.result.whenComplete { outcome, _ ->
            val map: WritableMap = Arguments.createMap()
            map.putString("status", outcome?.status ?: "cancelled")
            outcome?.params?.let { params ->
                val p = Arguments.createMap()
                for ((k, v) in params) p.putString(k, v)
                map.putMap("params", p)
            }
            promise.resolve(map)
        }
    }

    @ReactMethod
    fun cancelCallbackListener(txId: String, promise: Promise) {
        synchronized(txLock) {
            current?.takeIf { it.id == txId }?.let { finish(it, Outcome("cancelled", null)) }
        }
        promise.resolve(null)
    }

    // ---------------------------------------------------------------------
    // Host id
    // ---------------------------------------------------------------------

    @ReactMethod
    fun getHostId(promise: Promise) {
        io.execute {
            try {
                promise.resolve(hostId())
            } catch (e: Exception) {
                promise.reject("HOST_ID", e.javaClass.simpleName)
            }
        }
    }

    /**
     * This installation's `ext_agent_host_id`. Random, opaque, not a secret, derived from no
     * personal or account identifier, and never backed up: a reinstall or restored device is a
     * new host and gets a new id.
     */
    private fun hostId(): String {
        val dir = File(reactApplicationContext.noBackupFilesDir, "lodnarb-host")
        val file = File(dir, "host-id")
        if (file.exists()) {
            val existing = file.readText(Charsets.UTF_8).trim()
            if (HOST_ID.matches(existing)) return existing
        }
        if (!dir.exists() && !dir.mkdirs()) throw java.io.IOException("cannot create host directory")
        val created = "urn:uuid:${UUID.randomUUID()}"
        val tmp = File(dir, "host-id.tmp")
        FileOutputStream(tmp).use { out ->
            out.write(created.toByteArray(Charsets.UTF_8))
            out.fd.sync()
        }
        Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        return created
    }

    // ---------------------------------------------------------------------
    // RS256
    // ---------------------------------------------------------------------

    /** True only for a valid RSASSA-PKCS1-v1_5 SHA-256 signature by a key of at least 2048 bits. */
    @ReactMethod
    fun verifyRs256(n: String, e: String, signingInput: String, signature: String, promise: Promise) {
        try {
            val decoder = Base64.getUrlDecoder()
            val modulus = BigInteger(1, decoder.decode(n))
            if (modulus.bitLength() < 2048) {
                promise.resolve(false)
                return
            }
            val key = KeyFactory.getInstance("RSA")
                .generatePublic(RSAPublicKeySpec(modulus, BigInteger(1, decoder.decode(e)))) as RSAPublicKey
            val verifier = Signature.getInstance("SHA256withRSA")
            verifier.initVerify(key)
            verifier.update(signingInput.toByteArray(Charsets.US_ASCII))
            promise.resolve(verifier.verify(decoder.decode(signature)))
        } catch (ex: Exception) {
            promise.resolve(false)
        }
    }

    // ---------------------------------------------------------------------
    // Secret store
    // ---------------------------------------------------------------------

    @ReactMethod
    fun secretRead(ref: String, promise: Promise) {
        io.execute {
            val map = Arguments.createMap()
            try {
                if (!secrets.isValidRef(ref)) {
                    map.putString("status", "unreadable")
                    map.putString("reason", "invalid_reference")
                } else when (val r = secrets.read(ref)) {
                    is LodnarbSecretStore.ReadResult.Ok -> {
                        map.putString("status", "ok")
                        map.putString("json", r.json)
                        map.putDouble("generation", r.generation.toDouble())
                    }
                    is LodnarbSecretStore.ReadResult.Missing -> map.putString("status", "missing")
                    is LodnarbSecretStore.ReadResult.Unreadable -> {
                        map.putString("status", "unreadable")
                        map.putString("reason", r.reason)
                        r.generation?.let { map.putDouble("generation", it.toDouble()) }
                    }
                }
            } catch (e: Exception) {
                map.putString("status", "unreadable")
                map.putString("reason", "read_${e.javaClass.simpleName}")
            }
            promise.resolve(map)
        }
    }

    @ReactMethod
    fun secretWrite(ref: String, json: String, expectedGeneration: Double, promise: Promise) {
        io.execute {
            val map = Arguments.createMap()
            try {
                if (!secrets.isValidRef(ref)) {
                    map.putString("status", "error")
                    map.putString("reason", "invalid_reference")
                } else when (val r = secrets.write(ref, json, expectedGeneration.toLong())) {
                    is LodnarbSecretStore.WriteResult.Ok -> {
                        map.putString("status", "ok")
                        map.putDouble("generation", r.generation.toDouble())
                    }
                    is LodnarbSecretStore.WriteResult.Conflict -> {
                        map.putString("status", "conflict")
                        r.currentGeneration?.let { map.putDouble("currentGeneration", it.toDouble()) }
                    }
                    is LodnarbSecretStore.WriteResult.Failed -> {
                        map.putString("status", "error")
                        map.putString("reason", r.reason)
                    }
                }
            } catch (e: Exception) {
                map.putString("status", "error")
                map.putString("reason", "write_${e.javaClass.simpleName}")
            }
            promise.resolve(map)
        }
    }

    @ReactMethod
    fun secretDelete(ref: String, promise: Promise) {
        io.execute {
            try {
                if (secrets.isValidRef(ref)) secrets.delete(ref)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("SECRET_DELETE", e.javaClass.simpleName)
            }
        }
    }

    override fun invalidate() {
        synchronized(txLock) {
            current?.let { finish(it, Outcome("cancelled", null)) }
            current = null
        }
        super.invalidate()
    }

    companion object {
        private val HOST_ID = Regex("^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
    }
}
