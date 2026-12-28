# A model from the PC over USB

LODNARB can load a `.gguf` file straight from a PC, without internet and without a second copy on the
phone. The phone needs free space for the file and a tenth more.

1. On the PC, in this repository, serve the folder with the model. It prints the address:

   ```powershell
   node scripts/serve-models.mjs C:\models 54321
   ```

2. Connect the phone with a USB cable, with USB debugging on, and give it the way to that port:

   ```powershell
   adb reverse tcp:54321 tcp:54321
   ```

3. In LODNARB: Models → **Add from an address**. Type the address, for example
   `http://localhost:54321/model.gguf`, and tap **Look at the file**. LODNARB reads only the start of
   the file and shows what it is.
4. Optional: the SHA-256 from `Get-FileHash C:\models\model.gguf`. With it LODNARB checks the whole file.
5. Tap **Download**. After a break it continues by itself, or with **Continue** once the cable and the
   server are back. After pulling the cable, step 2 is needed again.

Remove the way in afterwards with `adb reverse --remove tcp:54321`, and stop the server with Ctrl+C.

## Other servers and addresses

- The server should answer `Range` requests. Python's `http.server` does not: a stopped download then
  starts again from the beginning, and LODNARB says so before it starts.
- `http://` is allowed for `localhost` and `127.0.0.1` only. Every other address needs `https://`.
- LODNARB does not follow a redirect from `https://` to `http://`, or from outside to the phone itself.
  It checks this before each start; the download then goes to the address found.
- An address can contain a key. LODNARB keeps it on the phone until the download is finished or
  deleted, and shows only the host.
- A model in several parts (`-00001-of-00003.gguf`) is not supported.
