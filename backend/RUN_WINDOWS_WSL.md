# Run MensiNet on Windows using WSL2

This is the recommended local workflow because the C++ core uses Linux `epoll` and POSIX sockets.

## 1. Extract the project on Windows

Example folder:

`C:\Users\Mensi\Downloads\MensiNet_v5_Final_UI\MensiNet`

## 2. Open Ubuntu / WSL

From PowerShell or Windows Terminal:

```powershell
wsl
```

## 3. Copy the project into the native WSL filesystem

Building under `/home/...` avoids permission/filesystem issues that may happen under `/mnt/c/...`.

```bash
cd ~
rm -rf mensinet
cp -r /mnt/c/Users/Mensi/Downloads/MensiNet_v5_Final_UI/MensiNet ./mensinet
cd ~/mensinet
```

If your extracted folder has a different name, adjust only the Windows path above.

## 4. Install build tools (one-time)

```bash
sudo apt update
sudo apt install build-essential cmake gdb valgrind nodejs npm -y
```

## 5. Build the C++ project

```bash
cd ~/mensinet
chmod +x scripts/build.sh
./scripts/build.sh
```

Expected binaries include `tcp_server_epoll`, `tcp_client`, and `stress_client`.

## 6. Start the C++ epoll core — Terminal 1

```bash
cd ~/mensinet
./build/tcp_server_epoll 9000
```

Keep this terminal open.

## 7. Start the dashboard — Terminal 2

Open another Ubuntu/WSL terminal:

```bash
cd ~/mensinet
MENSINET_HOST=127.0.0.1 MENSINET_PORT=9000 PORT=8080 node frontend/server.js
```

Keep this terminal open.

## 8. Open the dashboard

Open Chrome or Edge on Windows:

`http://localhost:8080`

You should see the MensiNet logo, Core Online status, `epoll`, user metrics, monitoring metrics, live charts, protection metrics, and architecture flow.

## 9. Connect a real user client — Terminal 3

Open another WSL terminal:

```bash
cd ~/mensinet
./build/tcp_client 127.0.0.1 9000
```

Send normal messages and watch **Active User Clients**, **User Messages**, and the trend charts change.

Useful commands:

```text
/health
/stats
/file sample_files/demo.txt
/quit
```

## 10. Test multiple concurrent clients

Open more terminals and run:

```bash
cd ~/mensinet
./build/tcp_client 127.0.0.1 9000
```

The dashboard should increase Active User Clients and Peak Concurrent Users.

## 11. Run automated observability verification

Stop the manually running server/dashboard first if they use the same ports, then:

```bash
cd ~/mensinet
chmod +x scripts/verify_observability.sh
./scripts/verify_observability.sh
```

## 12. Stop the local app

Press `Ctrl+C` in the dashboard terminal and the C++ server terminal.


## Browser client (recommended demo)

After Terminal 1 runs the epoll core and Terminal 2 runs `dashboard/server.js`, open:

```text
http://localhost:8080
```

In **Browser Client**:

1. enter your name and click **Connect**
2. type a message and click **Send**
3. choose a file from Windows and click **Upload to MensiNet**
4. watch the progress bar and C++ upload-complete response
5. open the same URL in another browser/incognito window and connect with another name to test live browser-to-browser messaging through the C++ core

No CLI client is required for this demo. The CLI remains available for low-level testing.

Automated browser API check:

```bash
./scripts/verify_web_client.sh
```
