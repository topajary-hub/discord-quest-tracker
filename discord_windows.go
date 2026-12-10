package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/gorilla/websocket"
)

const cdpPort = "9223"

var (
	cdpMu     sync.Mutex
	cdpConn   *websocket.Conn
	cdpWSURL  string
	cdpNextID int

	user32DLL              = syscall.NewLazyDLL("user32.dll")
	procEnumWindows        = user32DLL.NewProc("EnumWindows")
	procGetWindowThreadPID = user32DLL.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible    = user32DLL.NewProc("IsWindowVisible")
	procShowWindow         = user32DLL.NewProc("ShowWindow")
	procSetForegroundWnd   = user32DLL.NewProc("SetForegroundWindow")
)

type cdpTarget struct {
	Type                 string `json:"type"`
	Title                string `json:"title"`
	URL                  string `json:"url"`
	WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
}

type evalRequest struct {
	ID     int                    `json:"id"`
	Method string                 `json:"method"`
	Params map[string]interface{} `json:"params"`
}

type evalResponse struct {
	ID     int `json:"id"`
	Result struct {
		Result struct {
			Value json.RawMessage `json:"value"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
	} `json:"result"`
}

func closeCDPConn() {
	if cdpConn != nil {
		_ = cdpConn.Close()
		cdpConn = nil
		cdpWSURL = ""
	}
}

func hiddenCmd(name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd
}

func getDiscordPIDs() map[uint32]bool {
	pids := make(map[uint32]bool)
	for _, proc := range []string{"Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe"} {
		cmd := hiddenCmd("tasklist", "/FI", "IMAGENAME eq "+proc, "/FO", "CSV", "/NH")
		var out bytes.Buffer
		cmd.Stdout = &out
		if err := cmd.Run(); err != nil {
			continue
		}
		for _, line := range strings.Split(out.String(), "\n") {
			parts := strings.Split(strings.TrimSpace(line), ",")
			if len(parts) >= 2 {
				pidStr := strings.Trim(parts[1], "\" ")
				var pid uint32
				if _, err := fmt.Sscanf(pidStr, "%d", &pid); err == nil && pid > 0 {
					pids[pid] = true
				}
			}
		}
	}
	return pids
}

func bringDiscordToFront() bool {
	pids := getDiscordPIDs()
	if len(pids) == 0 {
		return false
	}

	found := false
	cb := syscall.NewCallback(func(hwnd uintptr, lparam uintptr) uintptr {
		var pid uint32
		procGetWindowThreadPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if pids[pid] {
			vis, _, _ := procIsWindowVisible.Call(hwnd)
			if vis != 0 {
				const swRestore = 9
				procShowWindow.Call(hwnd, swRestore)
				procSetForegroundWnd.Call(hwnd)
				found = true
			}
		}
		return 1
	})

	procEnumWindows.Call(cb, 0)
	return found
}

func findDiscordExe() string {
	localAppData := os.Getenv("LOCALAPPDATA")
	if localAppData == "" {
		return ""
	}
	variants := []struct {
		dir string
		exe string
	}{
		{"Discord", "Discord.exe"},
		{"DiscordPTB", "DiscordPTB.exe"},
		{"DiscordCanary", "DiscordCanary.exe"},
	}
	for _, v := range variants {
		discordDir := filepath.Join(localAppData, v.dir)
		matches, err := filepath.Glob(filepath.Join(discordDir, "app-*", v.exe))
		if err == nil && len(matches) > 0 {
			sort.Strings(matches)
			return matches[len(matches)-1]
		}
		updateExe := filepath.Join(discordDir, "Update.exe")
		if _, err := os.Stat(updateExe); err == nil {
			return updateExe
		}
	}
	return ""
}

func isDiscordRunning() bool {
	for _, proc := range []string{"Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe"} {
		cmd := hiddenCmd("tasklist", "/FI", "IMAGENAME eq "+proc, "/NH")
		var out bytes.Buffer
		cmd.Stdout = &out
		if err := cmd.Run(); err == nil && strings.Contains(strings.ToLower(out.String()), strings.ToLower(proc)) {
			return true
		}
	}
	return false
}

func isDebugPortReachable() bool {
	client := &http.Client{Timeout: 700 * time.Millisecond}
	resp, err := client.Get("http://127.0.0.1:" + cdpPort + "/json/version")
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func getDiscordWSTarget() (string, error) {
	client := &http.Client{Timeout: 2000 * time.Millisecond}
	resp, err := client.Get("http://127.0.0.1:" + cdpPort + "/json")
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}

	var targets []cdpTarget
	if err := json.Unmarshal(body, &targets); err != nil {
		return "", err
	}

	var bestWS string
	var fallbackWS string
	for _, t := range targets {
		if t.Type != "page" || t.WebSocketDebuggerURL == "" {
			continue
		}
		u := strings.ToLower(t.URL)
		if strings.Contains(u, "updater") || strings.Contains(u, "splash") || strings.Contains(u, "overlay") {
			continue
		}
		if strings.Contains(u, "discord.com") || strings.Contains(u, "discordapp.com") {
			if strings.Contains(u, "/channels/") || strings.Contains(u, "/app") || strings.Contains(u, "/quests") || strings.Contains(u, "/quest-home") {
				bestWS = t.WebSocketDebuggerURL
				break
			}
			if fallbackWS == "" {
				fallbackWS = t.WebSocketDebuggerURL
			}
		}
	}
	if bestWS != "" {
		return bestWS, nil
	}
	if fallbackWS != "" {
		return fallbackWS, nil
	}
	return "", fmt.Errorf("окно Discord загружается")
}

func evalInDiscord(expression string) (string, error) {
	cdpMu.Lock()
	defer cdpMu.Unlock()

	wsURL := cdpWSURL
	if cdpConn == nil || wsURL == "" {
		foundURL, err := getDiscordWSTarget()
		if err != nil {
			return "", err
		}
		wsURL = foundURL
	}

	if cdpConn == nil || cdpWSURL != wsURL {
		closeCDPConn()
		dialer := websocket.Dialer{HandshakeTimeout: 3 * time.Second}
		conn, _, err := dialer.Dial(wsURL, nil)
		if err != nil {
			foundURL, findErr := getDiscordWSTarget()
			if findErr != nil {
				return "", err
			}
			conn, _, err = dialer.Dial(foundURL, nil)
			if err != nil {
				return "", err
			}
			wsURL = foundURL
		}
		conn.SetReadLimit(16 * 1024 * 1024)
		cdpConn = conn
		cdpWSURL = wsURL
	}

	cdpNextID++
	reqID := cdpNextID

	req := evalRequest{
		ID:     reqID,
		Method: "Runtime.evaluate",
		Params: map[string]interface{}{
			"expression":    expression,
			"returnByValue": true,
			"awaitPromise":  true,
		},
	}

	_ = cdpConn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := cdpConn.WriteJSON(req); err != nil {
		closeCDPConn()
		return "", err
	}

	_ = cdpConn.SetReadDeadline(time.Now().Add(15 * time.Second))
	for {
		var evalResp evalResponse
		if err := cdpConn.ReadJSON(&evalResp); err != nil {
			closeCDPConn()
			return "", err
		}
		if evalResp.ID != reqID {
			continue
		}
		if evalResp.Result.ExceptionDetails != nil {
			return "", fmt.Errorf("JS exception: %s", evalResp.Result.ExceptionDetails.Text)
		}

		var strVal string
		if err := json.Unmarshal(evalResp.Result.Result.Value, &strVal); err == nil {
			return strVal, nil
		}
		return string(evalResp.Result.Result.Value), nil
	}
}

func launchOrRestartDiscordWithDebug() error {
	if _, err := getDiscordWSTarget(); err == nil {
		return nil
	}

	if isDebugPortReachable() {
		waitBoot := time.Now().Add(10 * time.Second)
		for time.Now().Before(waitBoot) {
			if _, err := getDiscordWSTarget(); err == nil {
				return nil
			}
			time.Sleep(350 * time.Millisecond)
		}
		return nil
	}

	exe := findDiscordExe()
	if exe == "" {
		return fmt.Errorf("Discord не найден в %%LOCALAPPDATA%%\\Discord")
	}

	if isDiscordRunning() {
		cdpMu.Lock()
		closeCDPConn()
		cdpMu.Unlock()

		for _, proc := range []string{"Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe"} {
			_ = hiddenCmd("taskkill", "/F", "/IM", proc, "/T").Run()
		}
		waitKill := time.Now().Add(5 * time.Second)
		for time.Now().Before(waitKill) && isDiscordRunning() {
			time.Sleep(200 * time.Millisecond)
		}
		time.Sleep(400 * time.Millisecond)
	}

	var startErr error
	if strings.HasSuffix(strings.ToLower(exe), "update.exe") {
		procName := "Discord.exe"
		lowerPath := strings.ToLower(exe)
		if strings.Contains(lowerPath, "discordptb") {
			procName = "DiscordPTB.exe"
		} else if strings.Contains(lowerPath, "discordcanary") {
			procName = "DiscordCanary.exe"
		}
		startErr = hiddenCmd(exe, "--processStart", procName, "--process-start-args=--remote-debugging-port="+cdpPort).Start()
	} else {
		startErr = hiddenCmd(exe, "--remote-debugging-port="+cdpPort).Start()
	}
	if startErr != nil {
		return startErr
	}

	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := getDiscordWSTarget(); err == nil {
			return nil
		}
		time.Sleep(450 * time.Millisecond)
	}

	return nil
}
