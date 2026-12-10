package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const serverAddr = "127.0.0.1:17395"

//go:embed web/index.html web/inject.js web/logo.png
var webFS embed.FS

var (
	injectedControllerJS string
	appStateMu           sync.Mutex
	hiddenToTray         bool
	exitTimer            *time.Timer
)

func setHiddenToTray(v bool) {
	appStateMu.Lock()
	defer appStateMu.Unlock()
	hiddenToTray = v
	if exitTimer != nil {
		exitTimer.Stop()
		exitTimer = nil
	}
}

func isHiddenToTray() bool {
	appStateMu.Lock()
	defer appStateMu.Unlock()
	return hiddenToTray
}

func cancelScheduledExit() {
	appStateMu.Lock()
	defer appStateMu.Unlock()
	if exitTimer != nil {
		exitTimer.Stop()
		exitTimer = nil
	}
}

func scheduleExitIfNotHidden() {
	appStateMu.Lock()
	defer appStateMu.Unlock()
	if hiddenToTray {
		return
	}
	if exitTimer != nil {
		exitTimer.Stop()
	}
	exitTimer = time.AfterFunc(1400*time.Millisecond, func() {
		if !isHiddenToTray() {
			shutdownAppCompletely()
		}
	})
}

func shutdownAppCompletely() {
	_, _ = evalInDiscord("window.__questTrackerV11 && window.__questTrackerV11.stop()")
	removeTrayIcon()
	os.Exit(0)
}

func openUIWindow(url string) {
	browsers := []string{
		filepath.Join(os.Getenv("ProgramFiles(x86)"), "Microsoft", "Edge", "Application", "msedge.exe"),
		filepath.Join(os.Getenv("ProgramFiles"), "Google", "Chrome", "Application", "chrome.exe"),
	}
	for _, b := range browsers {
		if _, err := os.Stat(b); err == nil {
			if exec.Command(b, "--app="+url, "--window-size=1260,800").Start() == nil {
				return
			}
		}
	}
	_ = exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
}

func wakeExistingInstance() bool {
	client := &http.Client{Timeout: 500 * time.Millisecond}
	resp, err := client.Post("http://"+serverAddr+"/api/show", "application/json", nil)
	if err == nil {
		_ = resp.Body.Close()
		return true
	}
	return false
}

func evalControllerCall(callJS string) (string, error) {
	script := fmt.Sprintf(`(() => {
		if (!window.__questTrackerV11) {
			%s
		}
		if (!window.__questTrackerV11) return "";
		return %s;
	})()`, injectedControllerJS, callJS)
	return evalInDiscord(script)
}

func writeTrackerJSON(w http.ResponseWriter, resStr string, err error) {
	w.Header().Set("Content-Type", "application/json")
	trimmed := strings.TrimSpace(resStr)
	if err != nil || trimmed == "" || !strings.HasPrefix(trimmed, "{") {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"ok":    false,
			"error": "Discord не подключён или ещё загружается",
		})
		return
	}
	_, _ = w.Write([]byte(`{"ok":true,"tracker":` + trimmed + `}`))
}

func main() {
	if wakeExistingInstance() {
		return
	}

	jsBytes, err := fs.ReadFile(webFS, "web/inject.js")
	if err != nil {
		fmt.Println("Read error:", err)
		return
	}
	injectedControllerJS = string(jsBytes)

	logoBytes, _ := fs.ReadFile(webFS, "web/logo.png")
	startSystemTray(logoBytes)

	if !isDiscordRunning() && findDiscordExe() != "" {
		_ = launchOrRestartDiscordWithDebug()
	}

	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		cancelScheduledExit()
		htmlBytes, err := fs.ReadFile(webFS, "web/index.html")
		if err != nil {
			http.Error(w, "UI not found", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(htmlBytes)
	})

	http.HandleFunc("/logo.png", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(logoBytes)
	})

	http.HandleFunc("/api/focus-discord", func(w http.ResponseWriter, r *http.Request) {
		ok := bringDiscordToFront()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"focused": ok})
	})

	http.HandleFunc("/api/clear-captcha", func(w http.ResponseWriter, r *http.Request) {
		resStr, err := evalControllerCall("window.__questTrackerV11.clearCaptcha()")
		writeTrackerJSON(w, resStr, err)
	})

	http.HandleFunc("/api/claim-all", func(w http.ResponseWriter, r *http.Request) {
		resStr, err := evalControllerCall("window.__questTrackerV11.claimAll()")
		writeTrackerJSON(w, resStr, err)
	})

	http.HandleFunc("/api/claim-one", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID string `json:"id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		idBytes, _ := json.Marshal(req.ID)
		resStr, err := evalControllerCall(fmt.Sprintf("window.__questTrackerV11.claimOne(%s)", string(idBytes)))
		writeTrackerJSON(w, resStr, err)
	})

	http.HandleFunc("/api/toggle-autoclaim", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			AutoClaim bool `json:"autoClaim"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		resStr, err := evalControllerCall(fmt.Sprintf("window.__questTrackerV11.setAutoClaim(%v)", req.AutoClaim))
		writeTrackerJSON(w, resStr, err)
	})

	http.HandleFunc("/api/status", handleStatus)
	http.HandleFunc("/api/start", handleAction)
	http.HandleFunc("/api/start-one", handleAction)
	http.HandleFunc("/api/stop", handleAction)
	http.HandleFunc("/api/enroll-all", handleAction)
	http.HandleFunc("/api/settings", handleAction)
	http.HandleFunc("/api/connect", handleAction)
	http.HandleFunc("/api/hide-tray", handleAction)
	http.HandleFunc("/api/quit", handleAction)
	http.HandleFunc("/api/window-closed", handleAction)
	http.HandleFunc("/api/show", handleAction)

	go func() {
		time.Sleep(350 * time.Millisecond)
		openUIWindow("http://" + serverAddr)
	}()

	if err := http.ListenAndServe(serverAddr, nil); err != nil {
		fmt.Println("Server error:", err)
	}
}
