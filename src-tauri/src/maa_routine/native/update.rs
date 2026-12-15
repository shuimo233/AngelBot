//! Let MAA's own installer finish even when AngelBot stops waiting.
use super::*;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
    JobObjectBasicAccountingInformation, QueryInformationJobObject,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
};
use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, PROCESS_SYNCHRONIZE};

fn pending(detail: &str) -> MaaRunResult {
    result("update_pending", format!("{detail}。本次未派发队列。"))
}

/// Unlike the normal task job this unnamed job has no kill-on-close limit:
/// cancellation or closing AngelBot must never interrupt an installation.
struct UpdateJob(OwnedHandle);

impl UpdateJob {
    fn new() -> Result<Self, MaaRunResult> {
        let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if raw.is_null() {
            return Err(pending("无法建立 MAA 更新进程组"));
        }
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(raw) }))
    }

    fn track(&self, child: &std::process::Child) -> Result<(), MaaRunResult> {
        if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) } == 0 {
            return Err(pending("已启动 MAA，但无法跟踪更新进程，请在 MAA 中核对"));
        }
        Ok(())
    }

    fn empty(&self) -> Result<bool, MaaRunResult> {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        let ok = unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                std::mem::size_of_val(&accounting) as u32,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(pending("无法核对更新进程组"));
        }
        Ok(accounting.ActiveProcesses == 0)
    }

    fn successor(&self, pid: u32, exe: &Path) -> Result<OwnedHandle, MaaRunResult> {
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if raw.is_null() {
            return Err(pending("无法核对新版 MAA"));
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut member = 0;
        let mut path = vec![0u16; 32768];
        let mut len = path.len() as u32;
        if unsafe { IsProcessInJob(raw, self.0.as_raw_handle(), &mut member) } == 0
            || member == 0
            || unsafe { QueryFullProcessImageNameW(raw, 0, path.as_mut_ptr(), &mut len) } == 0
            || fs::canonicalize(String::from_utf16_lossy(&path[..len as usize]))
                .ok()
                .as_deref()
                != Some(exe)
        {
            return Err(pending("检测到其他 MAA 实例，已让出控制"));
        }
        Ok(handle)
    }
}

pub(super) fn apply(
    install: &Install,
    original: &Value,
    deadline: Instant,
    cancelled: &dyn Fn(bool) -> bool,
) -> Result<(), MaaRunResult> {
    validate_config(original).map_err(|s| result("failed", s))?;
    let remote = remote(
        original,
        profile_name(original).map_err(|e| result("failed", e))?,
    )
    .map_err(|e| result("failed", e))?;
    if remote
        .get(REMOTE_KEYS[0])
        .and_then(Value::as_str)
        .is_some_and(|endpoint| !endpoint.trim().is_empty())
    {
        return Err(pending("MAA 已配置其他远控服务，请在 MAA 中完成更新"));
    }
    // Auto-maintenance applies packages registered under the trusted installation.
    let package = original["Update"]["UpdatePackage"]
        .as_str()
        .unwrap_or_default();
    if !fs::canonicalize(install.root.join(package))
        .is_ok_and(|path| path.starts_with(&install.root))
    {
        return Err(pending("更新包不在已授权安装目录内，请在 MAA 中检查更新"));
    }
    let mut gui = LogTail::new(install.root.join("debug/gui.log")).map_err(|s| pending(&s))?;
    let mut core = LogTail::new(install.root.join("debug/asst.log")).map_err(|s| pending(&s))?;
    let mut evidence = QueueEvidence::default();
    let job = UpdateJob::new()?;
    let mut cmd = Command::new(&install.exe);
    cmd.arg("--skip-startup-auto-run")
        .current_dir(&install.root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    crate::child_process_env::apply_minimal_child_environment(&mut cmd);
    if Instant::now() >= deadline {
        return Err(pending("本次运行时间已到，更新尚未开始"));
    }
    if app_running(&install.exe).map_err(|s| pending(&s))? {
        return Err(result("skipped", "MAA 已打开，本次未启动更新"));
    }
    update_idle(&install.exe).map_err(|s| result("update_pending", s))?;
    let (_, current) = install.read_config().map_err(|s| pending(&s))?;
    if current != *original {
        return Err(pending("MAA 的配置已改变，本次未开始更新"));
    }
    if cancelled(false) || cancelled(true) {
        return Err(result("cancelled", "本次已停止，未启动 MAA 更新"));
    }
    let mut launcher = cmd
        .spawn()
        .map_err(|e| pending(&format!("无法启动官方 MAA 更新流程：{e}")))?;
    // An exceptionally fast launcher may already have exited; never attach
    // to an unverified process or terminate an installer in that situation.
    job.track(&launcher)?;

    let mut close_requested: Option<(OwnedHandle, Instant)> = None;
    loop {
        if cancelled(true) {
            return Err(result(
                "cancelled",
                "已停止等待 MAA 更新，更新程序可继续完成；本次未派发队列。",
            ));
        }
        if Instant::now() >= deadline {
            return Err(pending("等待 MAA 更新超时，更新程序可继续完成"));
        }
        gui.drain(&mut evidence, true).map_err(|s| pending(&s))?;
        core.drain(&mut evidence, false).map_err(|s| pending(&s))?;
        if evidence.is_uncertain() {
            return Err(result(
                "attention_required",
                "更新期间观察到队列活动或日志不完整，未再次派发。",
            ));
        }
        if install
            .root
            .join("pending-update-failure.txt")
            .try_exists()
            .map_err(|_| pending("无法核对更新结果"))?
        {
            return Err(pending("MAA 报告更新失败，请在 MAA 中修复"));
        }
        if let Some((handle, at)) = &close_requested {
            if unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } == WAIT_OBJECT_0 {
                return Ok(());
            }
            if at.elapsed() >= Duration::from_secs(10) {
                return Err(pending("MAA 已更新，请关闭新版窗口后再运行"));
            }
        } else if launcher
            .try_wait()
            .map_err(|_| pending("无法检查 MAA 更新启动器"))?
            .is_some()
        {
            if job.empty()? {
                return Err(pending(
                    "更新进程已退出，未确认新版 MAA 就绪，请打开 MAA 检查",
                ));
            }
            if evidence.update_applied && evidence.ready {
                let pids = matching_pids(&install.exe).map_err(|s| pending(&s))?;
                if pids.len() > 1 {
                    return Err(pending("同时存在其他 MAA 实例，已让出控制"));
                }
                if let [pid] = pids.as_slice() {
                    let handle = job.successor(*pid, &install.exe)?;
                    let current = Install::open(
                        install
                            .exe
                            .to_str()
                            .ok_or_else(|| pending("MAA 安装路径无效"))?,
                    )
                    .map_err(|s| pending(&s))?;
                    if current.exe != install.exe || current.config != install.config {
                        return Err(pending("更新后安装路径已改变"));
                    }
                    let (_, current_config) = current.read_config().map_err(|s| pending(&s))?;
                    if let Some(pending_package) = current.pending_update(&current_config) {
                        return Err(result("update_pending", pending_package.notice()));
                    }
                    recheck_run_config(original, &current_config)
                        .map_err(|s| result("failed", s))?;
                    // Keep the process handle open through WM_CLOSE to prevent PID reuse.
                    unsafe {
                        EnumWindows(Some(close_owned_window), *pid as LPARAM);
                    }
                    close_requested = Some((handle, Instant::now()));
                }
            }
        }
        thread::sleep(Duration::from_millis(150));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;

    const FIXTURE_DIRECTORY: &str = "ANGELBOT_TEST_MAA_UPDATE_JOB_DIRECTORY";
    const FIXTURE_SUCCESSOR: &str = "ANGELBOT_TEST_MAA_UPDATE_JOB_SUCCESSOR";

    fn fixture_command() -> Command {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "maa_routine::native::update::tests::only_job_descendants_match_and_an_unobserved_install_is_allowed_to_finish",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        cmd
    }

    #[test]
    fn only_job_descendants_match_and_an_unobserved_install_is_allowed_to_finish() {
        // Child invocations of this test act as the official launcher and successor.
        if let Some(directory) = std::env::var_os(FIXTURE_DIRECTORY) {
            let directory = PathBuf::from(directory);
            if std::env::var_os(FIXTURE_SUCCESSOR).is_some() {
                let limit = Instant::now() + Duration::from_secs(60);
                while directory.exists() && !directory.join("finish").exists() {
                    assert!(Instant::now() < limit, "parent did not finish the fixture");
                    thread::sleep(Duration::from_millis(20));
                }
                if directory.exists() {
                    fs::write(directory.join("finished"), b"completed after release").unwrap();
                }
            } else {
                // Spawn only after the parent assigned this launcher to its job.
                let mut go = [0u8];
                std::io::stdin().read_exact(&mut go).unwrap();
                let successor = fixture_command()
                    .env(FIXTURE_SUCCESSOR, "1")
                    .spawn()
                    .unwrap();
                fs::write(directory.join("pid"), successor.id().to_string()).unwrap();
            }
            return;
        }

        let temp = tempfile::tempdir().unwrap();
        let mut launcher = fixture_command()
            .env(FIXTURE_DIRECTORY, temp.path())
            .env_remove(FIXTURE_SUCCESSOR)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let job = UpdateJob::new().map_err(|error| error.summary).unwrap();
        job.track(&launcher).map_err(|e| e.summary).unwrap();
        launcher.stdin.take().unwrap().write_all(b"x").unwrap();
        assert!(launcher.wait().unwrap().success());
        let pid: u32 = fs::read_to_string(temp.path().join("pid"))
            .unwrap()
            .parse()
            .unwrap();
        let exe = fs::canonicalize(std::env::current_exe().unwrap()).unwrap();
        let handle = job.successor(pid, &exe).map_err(|e| e.summary).unwrap();
        assert!(job.successor(std::process::id(), &exe).is_err());
        assert!(job.successor(pid, &temp.path().join("other.exe")).is_err());
        drop(job);
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
            WAIT_TIMEOUT
        );
        fs::write(temp.path().join("finish"), []).unwrap();
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 10000) },
            WAIT_OBJECT_0
        );
        assert_eq!(
            fs::read(temp.path().join("finished")).unwrap(),
            b"completed after release"
        );
    }
}
