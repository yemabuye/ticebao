// ============================================
// 体测宝 - 授权流程 v2
// - 全局试用到期日：2027-01-31（全平台统一）
// - 注册：邮箱验证码 → 设置密码
// - 到期后功能灰化，可看不能用
// - 永久码：绕过全局到期
// ============================================

// ====== 全局硬编码 ======
const TRIAL_END = new Date('2027-01-31T23:59:59Z');
function trialDaysLeft() { return Math.ceil((TRIAL_END - new Date()) / 86400000); }
function isTrialExpired() { return new Date() > TRIAL_END; }

// ====== 全局状态 ======
let state = {
    authed: false,
    userEmail: null,
    userPlan: null,
    planExpires: null,     // 永久码为 null，体验码有值
    signupStep: 0,         // 0=未开始 1=已发验证码 2=待设密码
    signupEmail: null,
    students: [],
    scores: [],
    absences: [],
    currentGrade: null,
    currentClass: null,
    timerStartTime: null,
    timerRunning: false,
    timerPausedAt: 0,
    countdownInterval: null,
    countValue: 0,
};

// ====== LocalStorage 读写 ======
const LS = {
    get(key, def) {
        try { return JSON.parse(localStorage.getItem(key)) ?? def; }
        catch { return def; }
    },
    set(key, val) { localStorage.setItem(key, JSON.stringify(val)); },
    del(key) { localStorage.removeItem(key); }
};

// ====== 自动加载 + 检查授权 ======
function loadFromStorage() {
    state.students = LS.get('tb_students', []);
    state.scores = LS.get('tb_scores', []);
    state.absences = LS.get('tb_absences', []);

    // 修正历史数据：班级显示成「七年级2」的统一补成「七年级2班」
    let classFixed = false;
    state.students = state.students.map(s => {
        const n = _normClass(s.grade, s.class_name);
        if (n.grade !== s.grade || n.class_name !== s.class_name) {
            classFixed = true;
            return Object.assign({}, s, { grade: n.grade, class_name: n.class_name });
        }
        return s;
    });
    if (classFixed) LS.set('tb_students', state.students);
    
    const auth = LS.get('tb_auth', null);
    if (auth) {
        state.authed = true;
        state.userEmail = auth.email;
        state.userPlan = auth.plan;
        state.planExpires = auth.expires;
        
        // 判断是否过期（两层：全局到期日 + 体验码到期日）
        if (auth.plan === 'PERMANENT') {
            state.userPlan = 'PERMANENT'; // 永不过期
        } else if (auth.expires && new Date(auth.expires) < new Date()) {
            // 体验码（如 1 天）过期
            state.userPlan = 'EXPIRED';
        } else if (isTrialExpired() && auth.plan !== 'PERMANENT') {
            // 全局到期日
            state.userPlan = 'EXPIRED';
        }
    }
}

function saveStudents() { 
    LS.set('tb_students', state.students); 
    // 异步推送到云端（连不上就跳过，不阻塞主流程）
    if (window.SB && SB.ready()) SB.syncStudents(state.students).catch(() => {});
}
function saveScores() {
    LS.set('tb_scores', state.scores);
    if (window.SB && SB.ready()) SB.syncScores(state.scores).catch(() => {});
}

// ====== 删除墓碑：本机删掉的记录记下来，同步时删云端，且永远不再合并回来 ======
function _delStore(kind) { return 'tb_del_' + kind; }
function _loadDel(kind) { try { return new Set(JSON.parse(localStorage.getItem(_delStore(kind)) || '[]')); } catch (e) { return new Set(); } }
function _saveDel(kind, set) { localStorage.setItem(_delStore(kind), JSON.stringify([...set].slice(-3000))); }
function _markDel(kind, ids) {
    const set = _loadDel(kind);
    (Array.isArray(ids) ? ids : [ids]).forEach(id => { if (id) set.add(id); });
    _saveDel(kind, set);
}
// 业务键墓碑：同一学生同一项目只保留一条，删掉后手机再推别的 id 也一起清掉
function _markScoreKey(studentId, project) {
    const set = _loadDel('score_keys'); set.add(studentId + '|' + project); _saveDel('score_keys', set);
}
function _unmarkScoreKey(studentId, project) {
    const set = _loadDel('score_keys'); set.delete(studentId + '|' + project); _saveDel('score_keys', set);
}
function _markStudentKey(name, cls) {
    const set = _loadDel('student_keys'); set.add(String(name || '') + '|' + String(cls || '')); _saveDel('student_keys', set);
}
function _unmarkStudentKey(name, cls) {
    const set = _loadDel('student_keys'); set.delete(String(name || '') + '|' + String(cls || '')); _saveDel('student_keys', set);
}
// 过滤掉已删除的记录（含业务键），防止任何拉取路径把它们带回来
function _filterDeleted(kind, list) {
    if (!Array.isArray(list)) return list;
    const ids = _loadDel(kind);
    if (kind === 'scores') {
        const keys = _loadDel('score_keys');
        return list.filter(x => !ids.has(x.id) && !keys.has(x.student_id + '|' + x.project));
    }
    if (kind === 'students') {
        const keys = _loadDel('student_keys');
        return list.filter(x => !ids.has(x.id) && !keys.has((x.name || '') + '|' + _classOf(x)));
    }
    return list.filter(x => !ids.has(x.id));
}
// ====== 请假记录（独立存储，不混入成绩，避免污染统计） ======
function saveAbsences() {
    LS.set('tb_absences', state.absences);
    if (window.SB && SB.ready()) SB.syncAbsences(state.absences).catch(() => {});
}
function getAbsence(studentId, project) { return state.absences.find(a => a.student_id === studentId && a.project === project); }
function toggleAbsence(studentId, project, navId) {
    const student = state.students.find(s => s.id === studentId);
    if (!student) return;
    const existing = getAbsence(studentId, project);
    if (existing) {
        _markDel('absences', existing.id);
        state.absences = state.absences.filter(a => a !== existing);
        saveAbsences();
        toast(`${student.name} 已取消「${project}」请假`, 'success');
    } else {
        const note = prompt(`给 ${student.name} 记「${project}」请假\n原因（可留空，直接点确定）：`);
        if (note === null) return; // 点了取消
        state.absences.push({ id: genUUID(), student_id: studentId, project, date: new Date().toISOString().slice(0, 10), note: note.trim() });
        saveAbsences();
        toast(`${student.name} 已记「${project}」请假`, 'success');
    }
    navigate(navId);
}
// 行内请假按钮（已请假显示红标记 + 撤销按钮）
function _absenceCell(studentId, project, navId) {
    const abs = getAbsence(studentId, project);
    if (abs) {
        const tip = abs.note ? `（${abs.note}）` : '';
        return `<span class="badge badge-fail" style="font-size:11px;margin:0 4px;" title="${tip}">请假${abs.note ? '·' + abs.note : ''}</span><button class="btn btn-sm btn-ghost" style="padding:4px 8px;font-size:12px;" onclick="toggleAbsence('${studentId}','${project}','${navId}')">↩ 撤销</button>`;
    }
    return `<button class="btn btn-sm btn-ghost" style="padding:4px 8px;font-size:12px;color:#dc2626;" onclick="toggleAbsence('${studentId}','${project}','${navId}')">🚫 请假</button>`;
}
// 导出请假名单 Excel（project 不传 = 导出全部项目）
function exportAbsences(project) {
    const list = project ? state.absences.filter(a => a.project === project) : state.absences;
    if (list.length === 0) return toast('没有请假记录', 'error');
    const stu = id => state.students.find(s => s.id === id);
    const aoa = [['姓名', '班级', '性别', '请假项目', '请假日期', '原因备注']];
    list.forEach(a => {
        const s = stu(a.student_id);
        aoa.push([s?.name || '(学生已删除)', s ? `${s.grade || ''}${s.class_name || ''}` : '', s?.gender || '', a.project, a.date, a.note || '']);
    });
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 12 }, { wch: 16 }, { wch: 6 }, { wch: 16 }, { wch: 12 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '请假名单');
    const now = new Date();
    const tag = project ? `_${project}` : '';
    XLSX.writeFile(wb, `体测宝_请假名单${tag}_${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}.xls`, { bookType: 'biff8' });
    toast('请假名单导出成功！', 'success');
}

// ====== 年级编号映射 ======
const GRADE_MAP = {
    '一年级': { code: 11, projects: ['BMI', '肺活量', '50米跑', '坐位体前屈', '一分钟跳绳'] },
    '二年级': { code: 12, projects: ['BMI', '肺活量', '50米跑', '坐位体前屈', '一分钟跳绳'] },
    '三年级': { code: 13, projects: ['BMI', '肺活量', '50米跑', '坐位体前屈', '一分钟跳绳', '一分钟仰卧起坐'] },
    '四年级': { code: 14, projects: ['BMI', '肺活量', '50米跑', '坐位体前屈', '一分钟跳绳', '一分钟仰卧起坐'] },
    '五年级': { code: 15, projects: ['BMI', '肺活量', '50米跑', '坐位体前屈', '一分钟跳绳', '一分钟仰卧起坐', '50米×8往返跑'] },
    '六年级': { code: 16, projects: ['BMI', '肺活量', '50米跑', '坐位体前屈', '一分钟跳绳', '一分钟仰卧起坐', '50米×8往返跑'] },
    '七年级': { code: 21, projects: ['BMI', '肺活量', '50米跑', '立定跳远', '坐位体前屈', '耐力跑', '仰卧起坐引体'] },
    '八年级': { code: 22, projects: ['BMI', '肺活量', '50米跑', '立定跳远', '坐位体前屈', '耐力跑', '仰卧起坐引体'] },
    '九年级': { code: 23, projects: ['BMI', '肺活量', '50米跑', '立定跳远', '坐位体前屈', '耐力跑', '仰卧起坐引体'] },
};

const EXPORT_COLUMNS = [
    '年级编号','班级编号','班级名称','学籍号','民族代码','姓名','性别','出生日期','家庭住址',
    '身高','体重','肺活量','50米跑','坐位体前屈','一分钟跳绳','一分钟仰卧起坐','50米×8往返跑',
    '立定跳远','800米跑','1000米跑','引体向上'
];

// ====== 班级筛选（全局，所有录入页面共用） ======
window._classFilter = '全部';
// 班级名统一：班级列是纯数字时补「班」；年级列里带班号（如 七年级2班）时自动拆开
function _normClass(grade, cls) {
    let g = String(grade || '').trim();
    let c = String(cls || '').trim();
    const m = g.match(/^(.+?年级)\s*(\d+)\s*班?$/);
    if (m) { g = m[1]; if (!c) c = m[2]; }
    if (c && /^\d+$/.test(c)) c = c + '班';
    return { grade: g, class_name: c };
}
function _classOf(s) {
    const n = _normClass(s.grade, s.class_name);
    return `${n.grade}${n.class_name || '未分班'}`;
}
// ====== 年级 / 性别项目规则（国家学生体质健康标准） ======
function _stageOf(grade) {
    const g = String(grade || '');
    if (/^[一二]年级/.test(g)) return 'p12';
    if (/^[三四]年级/.test(g)) return 'p34';
    if (/^[五六]年级/.test(g)) return 'p56';
    return 'j';
}
function _projectAllowedFor(project, grade, gender) {
    if (!grade) return true;
    const st = _stageOf(grade);
    if (project === '一分钟跳绳') return st !== 'j';
    if (project === '50米×8往返跑') return st === 'p56';
    if (project === '立定跳远' || project === '耐力跑') return st === 'j';
    if (project === '仰卧起坐引体') return st === 'j' && gender !== '女';
    if (project === '一分钟仰卧起坐') return (st === 'j' && gender !== '男') || st === 'p34' || st === 'p56';
    return true;
}
function _homeScope() {
    const cf = window._classFilter || '全部';
    const base = state.students.filter(s => cf === '全部' || _classOf(s) === cf);
    const grades = Array.from(new Set(base.map(s => s.grade || '')));
    return { grades: grades.length ? grades : [''], gender: window._genderFilter || '全部' };
}
function _homeAllowed(project) {
    if (!project) return true;
    if (state.students.length === 0) return true;
    const { grades, gender } = _homeScope();
    return grades.some(g => {
        if (gender === '男' || gender === '女') return _projectAllowedFor(project, g, gender);
        return _projectAllowedFor(project, g, '男') || _projectAllowedFor(project, g, '女');
    });
}
function _homeCard(nav, project, icon, name, desc) {
    const ok = _homeAllowed(project);
    const click = ok ? "navigate('" + nav + "')" : "toast('本年级没有这个测试项目','error')";
    return '<div class="card ' + (ok ? '' : 'card-disabled') + '" onclick="' + click + '" style="cursor:pointer;"><div style="font-size:24px;">' + icon + '</div><div style="font-weight:600;margin-top:6px;">' + name + '</div><div class="text-muted" style="font-size:12px;">' + desc + '</div></div>';
}
function _getAllClasses() {
    const set = new Set();
    state.students.forEach(s => set.add(_classOf(s)));
    return Array.from(set).sort();
}
function _getFilteredStudents() {
    let list = state.students;
    const cf = window._classFilter || '全部';
    if (cf !== '全部') list = list.filter(s => _classOf(s) === cf);
    const gf = window._genderFilter || '全部';
    if (gf !== '全部') list = list.filter(s => (s.gender || '') === gf);
    return list;
}
function _classFilterBar() {
    const classes = _getAllClasses();
    if (classes.length <= 1) return ''; // 只有一个班级不显示筛选器
    const opts = ['全部', ...classes];
    return `<div class="card" style="padding:10px 16px;margin-bottom:12px;background:#eff6ff;border-color:#bfdbfe;">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span style="font-size:13px;color:#1e40af;font-weight:600;">🏫 班级筛选：</span>
            <select class="input" style="padding:4px 10px;font-size:13px;width:auto;" 
                onchange="window._classFilter=this.value;window._reloadFiltered&&window._reloadFiltered();">
                ${opts.map(c => `<option value="${c}" ${c===window._classFilter?'selected':''}>${c}</option>`).join('')}
            </select>
            <span style="font-size:12px;color:#64748b;">当前 ${_getFilteredStudents().length} / ${state.students.length} 人</span>
        </div>
    </div>`;
}
function _reloadFiltered() {
    if (window._entryReload) { try { window._entryReload(); } catch (e) { /* 忽略 */ } }
    else renderHome();
}

// ====== 语音播报（Web Speech API，纯前端） ======
window._speechQueue = [];
window._speechPlaying = false;
function _speak(text) {
    if (!('speechSynthesis' in window)) return; // 浏览器不支持
    try {
        // 停掉当前播报，立即播新的
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'zh-CN';
        u.rate = 1.0;
        u.pitch = 1.0;
        u.volume = 1.0;
        speechSynthesis.speak(u);
    } catch(e) { /* 忽略 */ }
}
function _stopSpeak() {
    if ('speechSynthesis' in window) speechSynthesis.cancel();
}

// ============================================
// 路由
// ============================================
function navigate(view) {
    document.getElementById('app').innerHTML = '';
    window.scrollTo(0, 0);
    window._liveView = view;
    
    // 未登录 → 强制去登录页（下载页除外）
    if (!state.authed && view !== 'auth' && view !== 'download') {
        renderAuth();
        return;
    }
    
    switch(view) {
        case 'auth': renderAuth(); break;
        case 'download': renderDownload(); break;
        case 'home': renderHome(); break;
        case 'timer': renderTimer(); break;
        case 'rope': renderRope(); break;
        case 'situp': renderSitup(); break;
        case 'endurance': renderEndurance(); break;
        case 'height': renderHeightEntry(); break;
        case 'vital': renderSingleEntry('肺活量','vital','ml'); break;
        case 'longjump': renderSingleEntry('立定跳远','longjump','cm'); break;
        case 'pullup': renderSingleEntry('仰卧起坐引体','pullup','次',{ label: '引体向上（男生）', onlyGender: '男' }); break;
        case 'sitflex': renderSingleEntry('坐位体前屈','sitflex','cm'); break;
        case 'rollcall': renderRollCall(); break;
        case 'students': renderStudents(); break;
        case 'scores': renderScoresManage(); break;
        case 'export': renderExport(); break;
        case 'analysis': renderAnalysis(); break;
        case 'admin': renderAdmin(); break;
        default: renderHome();
    }
    
    // 到期 → 在页面顶部叠加灰色遮罩（功能灰化）
    if (state.authed && state.userPlan === 'EXPIRED') {
        setTimeout(addExpiredOverlay, 50);
    }
}

function addExpiredOverlay() {
    // 去掉旧的
    document.getElementById('expired-overlay')?.remove();
    
    const banner = document.createElement('div');
    banner.id = 'expired-overlay';
    banner.innerHTML = `
    <div style="position:fixed;top:0;left:0;right:0;background:linear-gradient(90deg,#991b1b,#dc2626);color:white;padding:12px 16px;z-index:9999;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.3);">
        ⏰ 试用已结束（${TRIAL_END.toLocaleDateString('zh-CN')} 到期），当前为只读模式。
        <a href="javascript:void(0)" onclick="navigate('home'); setTimeout(addUpgradeModal,100)" style="color:#fef3c7;text-decoration:underline;margin-left:10px;">👉 购买永久版解锁全部功能</a>
        <button onclick="this.parentElement.remove()" style="float:right;background:rgba(255,255,255,0.2);border:none;color:white;padding:2px 8px;border-radius:4px;cursor:pointer;">✕</button>
    </div>`;
    document.body.appendChild(banner);
    document.body.style.paddingTop = '0'; // fixed banner
}

function addUpgradeModal() {
    if (state.userPlan !== 'EXPIRED') return;
    document.getElementById('upgrade-modal')?.remove();
    
    const modal = document.createElement('div');
    modal.id = 'upgrade-modal';
    modal.innerHTML = `
    <div style="position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10000;display:flex;align-items:center;justify-content:center;">
        <div style="background:white;border-radius:16px;padding:28px;max-width:420px;width:90%;box-shadow:0 20px 60px rgba(0,0,0,0.3);">
            <div style="text-align:center;font-size:40px;">👑</div>
            <div style="text-align:center;font-size:20px;font-weight:700;margin-top:8px;">升级永久版</div>
            <div style="text-align:center;font-size:13px;color:#888;margin:8px 0 20px;">解锁所有功能 · 永久使用 · 免费升级</div>
            <div style="background:linear-gradient(135deg,#fef3c7,#fde68a);border-radius:10px;padding:16px;margin-bottom:16px;">
                <div style="font-weight:700;color:#92400e;margin-bottom:8px;">💰 购买方式</div>
                <div style="font-size:13px;color:#78350f;line-height:1.7;">
                    添加微信咨询购买：<br>
                    <b style="display:inline-block;background:#7c2d12;color:#fef3c7;padding:4px 14px;border-radius:6px;font-size:16px;margin-top:6px;">pp33721</b>
                </div>
            </div>
            <div style="background:#f0fdf4;border:1px solid #86efac;border-radius:10px;padding:16px;margin-bottom:16px;">
                <div style="font-weight:600;color:#166534;margin-bottom:8px;">🔑 输入激活码</div>
                <input id="upgrade-code" class="input" style="text-transform:uppercase;margin-bottom:10px;" placeholder="TCB-PERMANENT-XXXXXX">
                <button class="btn btn-primary btn-block" onclick="doRedeemFromModal()">✅ 激活</button>
            </div>
            <button class="btn btn-block btn-ghost" onclick="document.getElementById('upgrade-modal').remove()">稍后再说</button>
        </div>
    </div>`;
    document.body.appendChild(modal);
}

async function doRedeemFromModal() {
    const code = document.getElementById('upgrade-code').value.trim().toUpperCase();
    if (!code) return toast('请输入激活码', 'error');
    
    toast('⏳ 验证中...', 'info');
    let ok = false, result = null;
    if (window.SB && SB.ready()) {
        result = await SB.verifyCode(code);
        if (result && result.ok) ok = true;
    }
    if (!ok) return toast('激活码无效或已使用', 'error');
    
    // 激活（区分永久码/体验码）
    const plan = result.plan || 'PERMANENT';
    const days = result.days ?? 99999;
    const expires = days >= 99999 ? null : new Date(Date.now() + days * 86400000).toISOString();
    
    state.userPlan = plan;
    state.planExpires = expires;
    LS.set('tb_auth', { email: state.userEmail, plan, expires });
    
    toast(`🎉 ${plan === 'PERMANENT' ? '永久版' : days + '天体验'}激活成功！`, 'success');
    document.getElementById('upgrade-modal')?.remove();
    document.getElementById('expired-overlay')?.remove();
    renderHome();
}

function toast(msg, type = '') {
    const t = document.createElement('div');
    t.className = 'toast ' + type;
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2500);
}

// ============================================
// 评分引擎
// ============================================
// 按短表名找评分表（数据文件里的 key 是 "表1-15  男生耐力跑..." 长名，这里做前缀兼容）
function resolveScoringTable(shortKey) {
    const tables = window.SCORING_TABLES?.tables || {};
    if (!shortKey) return null;
    if (tables[shortKey]) return tables[shortKey];
    const foundKey = Object.keys(tables).find(k =>
        k === shortKey || k.startsWith(shortKey + ' ') || k.startsWith(shortKey + '\u3000')
    );
    return foundKey ? tables[foundKey] : null;
}

// 把表格单元格统一转成数字；耐力跑单元格是 3'17" 这种分秒，转成秒
function parseScoreCell(v) {
    if (typeof v === 'number') return v;
    if (v === null || v === undefined || v === '') return NaN;
    const s = String(v).trim();
    const m = s.match(/(\d+)\s*['′’]\s*(\d{1,2})/);
    if (m) return parseInt(m[1]) * 60 + parseInt(m[2]);
    return parseFloat(s.replace(/[^\d.]/g, ''));
}

function getScore(grade, gender, project, value) {
    if (value === null || value === undefined || value === '') return null;
    if (project === 'BMI') return calcBMI(grade, gender, value);
    const projectMap = {
        '肺活量': {男: '表1-3', 女: '表1-4'},
        '50米跑': {男: '表1-5', 女: '表1-6'},
        '坐位体前屈': {男: '表1-7', 女: '表1-8'},
        '一分钟跳绳': {男: '表1-9', 女: '表1-10'},
        '立定跳远': {男: '表1-11', 女: '表1-12'},
        '一分钟仰卧起坐': {男: '表1-13', 女: '表1-14'},
        '仰卧起坐引体': {男: '表1-13', 女: '表1-14'},
        '耐力跑': {男: '表1-15', 女: '表1-16'},
        '50米×8往返跑': {男: '表1-15', 女: '表1-16'},
    };
    const tableKey = projectMap[project];
    if (!tableKey) return null;
    const table = resolveScoringTable(gender === '女' ? tableKey.女 : tableKey.男);
    if (!table || !table[0]) return null;
    const gradeCol = grade;
    const smallerIsBetter = ['50米跑', '50米×8往返跑', '耐力跑'].includes(project);
    const numVal = parseScoreCell(value);
    if (isNaN(numVal)) return null;
    // 有的表从低到高排、有的从高到低排，所以遍历全表取最高分
    let best = null;
    for (let row of table) {
        const rowVal = parseScoreCell(row[gradeCol]);
        if (isNaN(rowVal)) continue;
        const match = smallerIsBetter ? numVal <= rowVal : numVal >= rowVal;
        if (!match || !row['等级']) continue;
        const sc = parseFloat(row['得分']);
        const score = isNaN(sc) ? 0 : sc;
        if (best === null || score > best.score) {
            best = { level: row['等级'], score: score, value: numVal };
        }
    }
    return best;
}

function calcBMI(grade, gender, bmiObj) {
    if (!bmiObj || !bmiObj.height || !bmiObj.weight) return null;
    const heightM = bmiObj.height / 100;
    const bmi = bmiObj.weight / (heightM * heightM);
    const table = resolveScoringTable(gender === '女' ? '表1-2' : '表1-1');
    if (!table) return null;
    const gradeCol = grade;
    const rows = [];
    for (let row of table) {
        const th = parseScoreCell(row[gradeCol]);
        if (isNaN(th) || !row['等级']) continue;
        const sc = parseFloat(row['得分']);
        rows.push({ level: row['等级'], score: isNaN(sc) ? 0 : sc, th: th });
    }
    const obese = rows.find(r => r.level === '肥胖');
    const over = rows.find(r => r.level === '超重');
    const normal = rows.find(r => r.level === '正常');
    const low = rows.find(r => r.level === '低体重');
    let hit = null;
    if (obese && bmi >= obese.th) hit = obese;
    else if (low && bmi < low.th) hit = low;
    else if (over && normal && bmi > normal.th) hit = over;
    else hit = normal;
    const bmiVal = Math.round(bmi * 10) / 10;
    if (hit) return { level: hit.level, score: hit.score, value: bmiVal, bmi: true };
    return { level: '正常', score: 100, value: bmiVal, bmi: true };
}

// ====== 官方总分权重（国家学生体质健康标准 2014 年修订） ======
const _OFFICIAL_WEIGHTS = {
    p12: { 'BMI': 15, '肺活量': 15, '50米跑': 20, '坐位体前屈': 30, '一分钟跳绳': 20 },
    p34: { 'BMI': 15, '肺活量': 15, '50米跑': 20, '坐位体前屈': 20, '一分钟跳绳': 20, '一分钟仰卧起坐': 10 },
    p56: { 'BMI': 15, '肺活量': 15, '50米跑': 20, '坐位体前屈': 10, '一分钟跳绳': 10, '一分钟仰卧起坐': 20, '50米×8往返跑': 10 },
    j:   { 'BMI': 15, '肺活量': 15, '50米跑': 20, '坐位体前屈': 10, '立定跳远': 10, '耐力跑': 20, '仰卧起坐引体': 10 }
};
function _weightOf(stage, project) {
    if (stage === 'j' && project === '一分钟仰卧起坐') return 10;
    return (_OFFICIAL_WEIGHTS[stage] || {})[project] || 0;
}
function _displayProject(p) {
    if (p === 'BMI') return '身高体重';
    if (p === '仰卧起坐引体') return '引体向上 / 仰卧起坐';
    return p;
}
function _targetGoodRate() {
    let v = parseFloat(window._targetGood);
    if (isNaN(v)) { try { v = parseFloat(localStorage.getItem('tcb_target_good')); } catch (e) {} }
    if (isNaN(v) || v <= 0 || v > 100 || v === 70) v = _nationGoodTarget();
    return v;
}
function setTargetGoodRate(v) {
    window._targetGood = String(v);
    try { localStorage.setItem('tcb_target_good', String(v)); } catch (e) {}
    renderAnalysis();
}
// 按官方权重算一个学生的总分；只有所有项目都录完才标记 complete
function _weightedTotal(student) {
    const st = _stageOf(student.grade);
    const projects = _scoreProjects(student).filter(p => p !== '身高' && p !== '体重');
    const items = [], missing = [];
    let sum = 0, wsum = 0;
    for (const p of projects) {
        const w = _weightOf(st, p);
        let r = null;
        if (p === 'BMI') {
            const hSc = state.scores.find(x => x.student_id === student.id && x.project === '身高');
            const wSc = state.scores.find(x => x.student_id === student.id && x.project === '体重');
            if (hSc && wSc) r = calcBMI(student.grade, student.gender, { height: hSc.value, weight: wSc.value });
        } else {
            const sc = state.scores.find(x => x.student_id === student.id && x.project === p);
            if (sc) r = getScore(student.grade, student.gender, p, sc.value);
        }
        if (r && typeof r.score === 'number' && !isNaN(r.score)) {
            sum += r.score * w / 100;
            wsum += w;
            items.push({ project: p, score: r.score, weight: w, level: r.level });
        } else {
            missing.push(p);
        }
    }
    const complete = missing.length === 0 && wsum >= 99.9;
    return { total: wsum > 0 ? sum / wsum * 100 : 0, complete, missing, items, stage: st };
}

// 反查：单项至少要达到多少测量值，才能拿到 targetScore 分
function _requiredValueForScore(student, project, targetScore) {
    const map = {
        '肺活量': { 男: '表1-3', 女: '表1-4' },
        '50米跑': { 男: '表1-5', 女: '表1-6' },
        '坐位体前屈': { 男: '表1-7', 女: '表1-8' },
        '一分钟跳绳': { 男: '表1-9', 女: '表1-10' },
        '立定跳远': { 男: '表1-11', 女: '表1-12' },
        '一分钟仰卧起坐': { 男: '表1-13', 女: '表1-14' },
        '仰卧起坐引体': { 男: '表1-13', 女: '表1-14' },
        '耐力跑': { 男: '表1-15', 女: '表1-16' },
        '50米×8往返跑': { 男: '表1-15', 女: '表1-16' }
    };
    const key = map[project];
    if (!key) return null;
    const table = resolveScoringTable(student.gender === '女' ? key.女 : key.男);
    if (!table) return null;
    const smaller = ['50米跑', '50米×8往返跑', '耐力跑'].includes(project);
    let best = null;
    for (const row of table) {
        const threshold = parseScoreCell(row[student.grade]);
        if (isNaN(threshold)) continue;
        const score = parseScoreCell(row['得分']);
        if (isNaN(score) || score < targetScore) continue;
        if (best === null || (smaller ? threshold > best : threshold < best)) best = threshold;
    }
    return best;
}
function _suggestionFor(x, project) {
    const item = x.wt.items.find(it => it.project === project);
    if (!item) return null;
    const gap = 80 - x.wt.total;
    if (gap <= 0) return null;
    const needScore = gap * 100 / item.weight;
    const requiredScore = item.score + needScore;
    const feasible = requiredScore <= 100.0001;
    return {
        project,
        item,
        gap,
        needScore,
        requiredScore: Math.min(100, requiredScore),
        feasible,
        requiredValue: feasible ? _requiredValueForScore(x.s, project, requiredScore) : null
    };
}
function _suggestionHtml(x, project) {
    if (!project) return '';
    const sg = _suggestionFor(x, project);
    if (!sg) return '';
    const isEnd = project === '耐力跑' || project === '50米×8往返跑';
    const unit = SCORE_UNITS[project] || '';
    const fmt = v => v === null || v === undefined ? '' : (isEnd ? fmtEndurance(v) : v);
    if (!sg.feasible) {
        const others = x.wt.items.filter(it => it.project !== 'BMI' && it.project !== project)
            .sort((a, b) => a.score - b.score).slice(0, 2);
        return '单项提到 100 分还不够，建议同时改：' + others.map(o => `${_displayProject(o.project)}（当前 ${o.score} 分）`).join('、');
    }
    const curSc = state.scores.find(sc => sc.student_id === x.s.id && sc.project === project);
    const curVal = curSc ? curSc.value : null;
    if (sg.requiredValue === null || sg.requiredValue === undefined) {
        return `建议把 ${_displayProject(project)} 提到 ${Math.ceil(sg.requiredScore)} 分以上`;
    }
    return `建议：${_displayProject(project)} 从 ${curVal !== null && curVal !== undefined ? fmt(curVal) : '未录'}${unit} 提到 ${fmt(sg.requiredValue)}${unit}左右（该项至少 ${Math.ceil(sg.requiredScore)} 分）`;
}


// ====== 批量补录记录（留痕 + 撤销） ======
function _loadScoreEdits() {
    try { return JSON.parse(localStorage.getItem('tb_score_edits') || '[]'); } catch (e) { return []; }
}
function _saveScoreEdits(list) {
    try { localStorage.setItem('tb_score_edits', JSON.stringify(list.slice(0, 30))); } catch (e) {}
}
function _scoreEditCounts() {
    const m = {};
    _loadScoreEdits().forEach(b => (b.items || []).forEach(it => { m[it.student_id] = (m[it.student_id] || 0) + 1; }));
    return m;
}
function _removeScoreSilent(studentId, project) {
    const scs = state.scores.filter(x => x.student_id === studentId && x.project === project);
    if (!scs.length) return;
    scs.forEach(sc => _markDel('scores', sc.id));
    _markScoreKey(studentId, project);
    state.scores = state.scores.filter(x => !(x.student_id === studentId && x.project === project));
    saveScores();
    if (window.SB && SB.ready() && typeof supabase !== 'undefined') {
        supabase.from('scores').delete().eq('student_id', studentId).eq('project', project).then(() => {}).catch(() => {});
    }
}
function bfUpdateCurrent(studentId) {
    const row = document.querySelector(`[data-bf-student="${studentId}"]`);
    if (!row) return;
    const p = row.querySelector('select').value;
    const sc = state.scores.find(x => x.student_id === studentId && x.project === p);
    const el = document.getElementById('bf-cur-' + studentId);
    if (el) el.textContent = '当前 ' + (sc && sc.value !== '' && sc.value !== null && sc.value !== undefined ? sc.value : '未录') + (SCORE_UNITS[p] || '');
    bfUpdateSuggestion(studentId);
    bfPreview();
}
function bfUpdateSuggestion(studentId) {
    const row = document.querySelector(`[data-bf-student="${studentId}"]`);
    const c = (window._bfCache || {})[studentId];
    if (!row || !c) return;
    const p = row.querySelector('select').value;
    const el = document.getElementById('bf-suggest-' + studentId);
    if (el) el.textContent = _suggestionHtml(c, p);
}
/** 输入框失焦：当前项目的值立即保存（值没变就不写） */
function bfCommitInput(studentId) {
    const row = document.querySelector(`[data-bf-student="${studentId}"]`);
    if (!row) return;
    const project = row.getAttribute('data-bf-project') || row.querySelector('select').value;
    const inp = row.querySelector('[data-bf-input]');
    const raw = inp ? String(inp.value).trim() : '';
    if (!raw) return;
    const val = parseFloat(raw);
    if (isNaN(val)) return;
    const oldSc = state.scores.find(x => x.student_id === studentId && x.project === project);
    if (oldSc && Number(oldSc.value) === val) return;
    saveScore(studentId, project, val, SCORE_UNITS[project] || '');
    const batch = {
        id: genUUID(),
        time: new Date().toISOString(),
        items: [{ student_id: studentId, project, old: oldSc ? oldSc.value : null, new: val, unit: SCORE_UNITS[project] || '' }]
    };
    const log = _loadScoreEdits();
    log.unshift(batch);
    _saveScoreEdits(log);
    const curEl = document.getElementById('bf-cur-' + studentId);
    if (curEl) curEl.textContent = '当前 ' + val + (SCORE_UNITS[project] || '');
    bfUpdateSuggestion(studentId);
    bfPreview();
}
/** 切换项目：先保存上一个项目的输入，再回填新项目当前成绩（没成绩就空白） */
function bfSwitchProject(studentId) {
    const row = document.querySelector(`[data-bf-student="${studentId}"]`);
    if (!row) return;
    bfCommitInput(studentId);
    const p = row.querySelector('select').value;
    row.setAttribute('data-bf-project', p);
    const inp = row.querySelector('[data-bf-input]');
    const sc = state.scores.find(x => x.student_id === studentId && x.project === p);
    if (inp) inp.value = (sc && sc.value !== null && sc.value !== undefined) ? sc.value : '';
    bfUpdateCurrent(studentId);
}
function bfPreviewTotal(sid) {
    const row = document.querySelector(`[data-bf-student="${sid}"]`);
    const cache = window._bfCache || {};
    const c = cache[sid];
    if (!row || !c) return c ? c.wt.total : 0;
    const project = row.querySelector('select').value;
    const raw = (row.querySelector('[data-bf-input]')?.value || '').trim();
    if (!raw) return c.wt.total;
    const val = parseFloat(raw);
    if (isNaN(val)) return c.wt.total;
    const r = getScore(c.s.grade, c.s.gender, project, val);
    const item = c.wt.items.find(it => it.project === project);
    if (!r || !item) return c.wt.total;
    return c.wt.total - item.score * item.weight / 100 + r.score * item.weight / 100;
}
function bfPreview() {
    const info = window._bfInfo || {};
    let goodNew = 0;
    document.querySelectorAll('[data-bf-student]').forEach(row => {
        const sid = row.getAttribute('data-bf-student');
        const nt = bfPreviewTotal(sid);
        if (nt >= 80) goodNew++;
        const el = document.getElementById('bf-newtotal-' + sid);
        if (el) {
            el.textContent = '预计 ' + nt.toFixed(1);
            el.style.color = nt >= 80 ? '#16a34a' : '#dc2626';
        }
    });
    const newGood = (info.baseGood || 0) + goodNew;
    const rate = info.judgedTotal ? newGood / info.judgedTotal * 100 : 0;
    const need = Math.max(0, Math.ceil((info.target || 0) / 100 * (info.judgedTotal || 0) - 1e-9) - newGood);
    const el = document.getElementById('bf-preview');
    if (el) el.innerHTML = `预计优良率 <b style="color:${rate >= (info.target || 0) ? '#16a34a' : '#dc2626'};">${rate.toFixed(1)}%</b> · 目标 ${info.target}%${need === 0 ? ' · 已达标' : ` · 还差 ${need} 人`}`;
}
function openBulkFixModal() {
    if (document.getElementById('bulk-fix-overlay')) return;
    const stu = window._analysisClass === '全部' ? state.students : state.students.filter(s => _classOf(s) === window._analysisClass);
    const all = stu.map(s => ({ s, wt: _weightedTotal(s) })).filter(x => x.wt.complete);
    const rows = all.filter(x => x.wt.total < 80).sort((a, b) => b.wt.total - a.wt.total).slice(0, 80);
    if (!rows.length) { toast('当前没有需要补录的学生', 'error'); return; }
    window._bfCache = {};
    rows.forEach(x => { window._bfCache[x.s.id] = x; });
    window._bfInfo = {
        baseGood: all.filter(x => x.wt.total >= 80).length,
        judgedTotal: all.length,
        target: _targetGoodRate()
    };
    const html = rows.map(({ s, wt }) => {
        const projects = _scoreProjects(s).filter(p => p !== '身高' && p !== '体重' && p !== 'BMI');
        const editable = wt.items.filter(it => it.project !== 'BMI');
        const weakest = editable.length ? editable.reduce((a, b) => a.score <= b.score ? a : b) : null;
        const def = weakest ? weakest.project : (projects[0] || '肺活量');
        const cur = state.scores.find(x => x.student_id === s.id && x.project === def);
        const unit = SCORE_UNITS[def] || '';
        return `<div data-bf-student="${s.id}" data-bf-project="${def}" style="padding:10px 0;border-bottom:1px solid #e5e7eb;">
            <div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;flex-wrap:wrap;">
                <span><b>${s.name}</b> <span style="color:#64748b;">${_classOf(s)}</span></span>
                <span style="color:#64748b;">当前 <b style="color:#1e293b;">${wt.total.toFixed(1)}</b> · 差 <b style="color:#dc2626;">${(80 - wt.total).toFixed(1)}</b> · <span id="bf-newtotal-${s.id}" style="color:#dc2626;font-weight:700;">预计 ${wt.total.toFixed(1)}</span></span>
            </div>
            <div style="display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap;">
                <select class="input" style="width:150px;padding:6px 8px;font-size:13px;" onchange="bfSwitchProject('${s.id}')">
                    ${projects.map(p => `<option value="${p}" ${p === def ? 'selected' : ''}>${_scoreLabel(p, s)}</option>`).join('')}
                </select>
                <input class="input" data-bf-input inputmode="decimal" placeholder="填真实补测值" value="${cur ? cur.value : ''}" style="flex:1;min-width:120px;padding:6px 10px;font-size:14px;" oninput="bfPreview()" onblur="bfCommitInput('${s.id}')">
                <span id="bf-cur-${s.id}" style="font-size:12px;color:#64748b;white-space:nowrap;">当前 ${cur ? cur.value : '未录'}${unit}</span>
            </div>
            <div id="bf-suggest-${s.id}" style="font-size:12px;color:#1d4ed8;margin-top:4px;">${_suggestionHtml({ s, wt }, def)}</div>
        </div>`;
    }).join('');
    document.body.insertAdjacentHTML('beforeend', `<div id="bulk-fix-overlay" class="modal-overlay">
        <div class="modal" style="max-width:560px;max-height:88vh;display:flex;flex-direction:column;">
            <div class="modal-title">📝 批量补录真实成绩</div>
            <div id="bf-preview" style="font-size:13px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:8px 10px;margin-bottom:8px;"></div>
            <div style="font-size:12px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:8px 10px;margin-bottom:10px;">
                只填学生补测后的真实成绩，留空表示不改。右边“预计”会按你填的值实时算出新总分，方便对照。保存后自动记录原值、新值和时间，可一键撤销。BMI 由身高体重自动计算，不能直接填。
            </div>
            <div style="overflow-y:auto;flex:1;min-height:0;">${html}</div>
            <div style="display:flex;gap:10px;margin-top:14px;">
                <button class="btn" style="flex:1;background:#e2e8f0;color:#334155;" onclick="closeBulkFixModal()">取消</button>
                <button class="btn btn-primary" style="flex:2;" onclick="saveBulkFix()">保存补录并覆盖原成绩</button>
            </div>
        </div>
    </div>`);
    bfPreview();
}
function closeBulkFixModal() {
    const el = document.getElementById('bulk-fix-overlay');
    if (el) el.remove();
    window._bfCache = null;
    window._bfInfo = null;
}
function saveBulkFix() {
    const rows = document.querySelectorAll('[data-bf-student]');
    const items = [];
    rows.forEach(row => {
        const sid = row.getAttribute('data-bf-student');
        const inp = row.querySelector('[data-bf-input]');
        const raw = inp ? String(inp.value).trim() : '';
        if (!raw) return;
        const val = parseFloat(raw);
        if (isNaN(val)) return;
        const project = row.getAttribute('data-bf-project') || row.querySelector('select').value;
        const oldSc = state.scores.find(x => x.student_id === sid && x.project === project);
        if (oldSc && Number(oldSc.value) === val) return;
        items.push({ student_id: sid, project, old: oldSc ? oldSc.value : null, new: val, unit: SCORE_UNITS[project] || '' });
    });
    if (!items.length) { toast('还没有填写新的成绩', 'error'); return; }
    if (!confirm(`确定保存 ${items.length} 条补录吗？所有修改都会留痕，可在看板撤销。`)) return;
    const batch = { id: genUUID(), time: new Date().toISOString(), items };
    items.forEach(it => saveScore(it.student_id, it.project, it.new, it.unit));
    const log = _loadScoreEdits();
    log.unshift(batch);
    _saveScoreEdits(log);
    closeBulkFixModal();
    toast(`已保存 ${items.length} 条补录，可撤销`, 'success');
    renderAnalysis();
}
function undoScoreEditBatch(batchId) {
    const log = _loadScoreEdits();
    const batch = log.find(b => b.id === batchId);
    if (!batch) return;
    if (!confirm(`确定撤销 ${new Date(batch.time).toLocaleString('zh-CN')} 的 ${batch.items.length} 条修正吗？会恢复修改前的成绩。`)) return;
    batch.items.forEach(it => {
        if (it.old === null || it.old === undefined) _removeScoreSilent(it.student_id, it.project);
        else saveScore(it.student_id, it.project, it.old, it.unit || SCORE_UNITS[it.project] || '');
    });
    _saveScoreEdits(log.filter(b => b.id !== batchId));
    toast('已撤销这批修正', 'success');
    renderAnalysis();
}


// ============================================
// 登录 / 注册（OTP 邮箱验证码 + 设置密码）
// ============================================
let authMode = 'login';

function renderAuth() {
    document.getElementById('app').innerHTML = `
    <div class="container" style="padding-top:60px;">
        <div class="auth-card" style="box-shadow:none;padding:20px 0;">
            <div class="activation-banner">
                <div style="font-size:14px;opacity:0.9;">🏃 体测宝 · 学校体育测试工具</div>
                <div style="font-size:20px;font-weight:600;margin-top:4px;">${state.signupStep === 2 ? '设置您的密码' : (authMode === 'signup' ? '邮箱验证码注册' : '登录您的账号')}</div>
                ${state.signupStep === 0 && authMode === 'signup' ? `<div style="font-size:12px;opacity:0.8;margin-top:8px;">✅ 注册即可免费使用到 ${TRIAL_END.toLocaleDateString('zh-CN')}</div>` : ''}
            </div>
            ${state.signupStep === 0 ? `
            <div style="display:flex;gap:0;margin-bottom:16px;border-radius:8px;overflow:hidden;">
                <div class="auth-tab ${authMode==='signup'?'active':''}" onclick="authMode='signup';renderAuth();">📝 注册</div>
                <div class="auth-tab ${authMode==='login'?'active':''}" onclick="authMode='login';renderAuth();">🔑 登录</div>
            </div>
            ${authMode === 'signup' ? renderSignupStep1() : renderLoginForm()}
            ` : state.signupStep === 1 ? renderSignupStep2() : renderSignupStep3()}
            ${renderAnnouncement()}
            ${renderAppDownload()}
        </div>
    </div>`;
}

function renderSignupStep1() {
    return `
    <div class="form-group">
        <label class="label">邮箱</label>
        <input id="auth-email" class="input" type="email" placeholder="example@school.com">
    </div>
    <button class="btn btn-primary btn-block btn-lg" onclick="sendOtp()">📧 发送验证码</button>
    <div style="text-align:center;margin-top:10px;font-size:12px;color:#888;">我们将发送验证码到您的邮箱</div>`;
}

function renderSignupStep2() {
    return `
    <div style="text-align:center;margin-bottom:12px;font-size:13px;color:#888;">验证码已发送至 <b>${state.signupEmail}</b></div>
    <div class="form-group">
        <label class="label">邮箱验证码（6 位数字）</label>
        <input id="auth-otp" class="input" type="text" placeholder="请输入 6 位验证码" autocomplete="one-time-code" inputmode="numeric" maxlength="6">
    </div>
    <button class="btn btn-primary btn-block btn-lg" onclick="verifyOtp()">✅ 验证并继续</button>
    <button class="btn btn-block btn-ghost" onclick="resendOtp()">📨 重新发送</button>
    <button class="btn btn-block btn-ghost" onclick="state.signupStep=0;renderAuth();">← 返回</button>`;
}

function renderSignupStep3() {
    return `
    <div style="text-align:center;margin-bottom:12px;font-size:13px;color:#888;">邮箱 <b>${state.signupEmail}</b> 已验证，请设置密码</div>
    <div class="form-group">
        <label class="label">密码（至少 6 位）</label>
        <input id="auth-password" class="input" type="password" placeholder="******">
    </div>
    <div class="form-group">
        <label class="label">确认密码</label>
        <input id="auth-password2" class="input" type="password" placeholder="******">
    </div>
    <button class="btn btn-primary btn-block btn-lg" onclick="finishSignup()">🎉 完成注册</button>`;
}

function renderLoginForm() {
    return `
    <div class="form-group">
        <label class="label">邮箱</label>
        <input id="auth-email" class="input" type="email" placeholder="example@school.com">
    </div>
    <div class="form-group">
        <label class="label">密码</label>
        <input id="auth-password" class="input" type="password" placeholder="******">
    </div>
    <button class="btn btn-primary btn-block btn-lg" onclick="doSignIn()">🔑 登录</button>
    <div style="text-align:right;margin:8px 0;">
        <a style="color:#2563eb;font-size:13px;cursor:pointer;" onclick="forgotPassword()">忘记密码？</a>
    </div>
    <button class="btn btn-block btn-ghost" onclick="authMode='signup';renderAuth();">📝 没有账号？注册</button>`;
}

// ============================================
// 安卓 App 下载卡片
// ============================================
function isMobileDevice() {
    return /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent);
}

function _appVersionLabel() {
    var v = window._appVersion || '';
    if (!v) { try { v = localStorage.getItem('tcb_app_ver') || ''; } catch (e) {} }
    return v || '1.2.6';
}
function _loadAppVersion() {
    fetch('apk/version.json?t=' + Date.now(), { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
            if (!d || !d.versionName) return;
            window._appVersion = d.versionName;
            try { localStorage.setItem('tcb_app_ver', d.versionName); } catch (e) {}
            var a = document.getElementById('app-ver-label');
            if (a) a.textContent = '现场计时录入，数据双向同步 v' + d.versionName;
            var b = document.getElementById('dl-ver-label');
            if (b) b.textContent = '⬇️ 下载安卓安装包 v' + d.versionName;
        }).catch(function () {});
}
// 国家学生体质健康标准（2027 年目标）要求的优良率
function _nationGoodTarget() {
    var gs = (state.students || []).map(function (s) { return String(s.grade || ''); });
    var stage = '初中';
    if (gs.some(function (g) { return /小学/.test(g) || /[一二三四五六]年级$/.test(g); })) stage = '小学';
    else if (gs.some(function (g) { return /高中/.test(g) || /高[一二三]/.test(g); })) stage = '高中';
    return stage === '小学' ? 65 : (stage === '高中' ? 50 : 60);
}
function renderAppBanner() {
    return `
    <div class="card" style="background:linear-gradient(135deg,#1e3a8a,#2563eb);color:white;display:flex;align-items:center;justify-content:space-between;gap:12px;">
        <div>
            <div style="font-weight:600;font-size:14px;">📲 安卓 App 更顺手</div>
            <div id="app-ver-label" style="font-size:12px;opacity:0.85;margin-top:2px;">现场计时录入，数据双向同步 v${_appVersionLabel()}</div>
        </div>
        <div onclick="navigate('download')" style="background:white;color:#1e3a8a;padding:8px 16px;border-radius:8px;font-size:13px;font-weight:600;white-space:nowrap;cursor:pointer;">去下载</div>
    </div>`;
}

function renderAppDownload() {
    return `
    <div class="card" style="margin-top:16px;text-align:left;">
        <div style="font-size:16px;font-weight:700;color:#1e3a8a;">📱 安卓 App 下载</div>
        <div style="font-size:12px;color:#64748b;margin:6px 0 12px;line-height:1.6;">
            现场计时、名单录入更快，数据与网页实时同步。iPhone 请直接使用网页版。
        </div>
        <div onclick="navigate('download')" class="btn btn-primary btn-block" style="text-align:center;cursor:pointer;">查看下载与安装方法 →</div>
        <div style="font-size:12px;color:#64748b;margin-top:10px;line-height:1.8;">
            包含扫码下载、安卓安装步骤、电脑传到手机的方法、iPhone 使用说明
        </div>
    </div>`;
}

// ============================================
// 下载引导页
// ============================================
function renderDownload() {
    document.getElementById('app').innerHTML = `
    <div class="container">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:16px;">
            <span onclick="navigate(state.authed ? 'home' : 'auth')" style="cursor:pointer;font-size:22px;padding:4px 8px;">←</span>
            <div style="font-size:18px;font-weight:700;">📲 下载体测宝 App</div>
        </div>

        <div class="card" style="text-align:center;">
            <div style="font-size:15px;font-weight:600;margin-bottom:12px;">用手机扫码打开本页</div>
            <div id="dl-qrcode" style="display:flex;justify-content:center;"></div>
            <div style="font-size:12px;color:#64748b;margin-top:12px;line-height:1.8;">
                微信扫码后，点右上角「···」<br>选「在浏览器打开」，否则无法下载安装包
            </div>
        </div>

        <div class="h2" style="margin-top:20px;">📱 安卓手机安装</div>
        <div class="card" style="font-size:13px;line-height:2;color:#334155;">
            <b>1.</b> 点下面的按钮下载安装包，约 24 MB<br>
            <b>2.</b> 手机会弹出下载确认页。荣耀、华为会跳到应用市场，显示「网页安装包 · 未经荣耀安全检测」，这是正常的<br>
            <b>3.</b> 点「下载」，等进度走完<br>
            <b>4.</b> 按钮变成「安装」后，点「安装」<br>
            <b>5.</b> 若提示「禁止安装未知应用」，点「设置」打开允许后返回；若提示「未经安全检测」，点「继续安装」<br>
            <b>6.</b> 装好打开，用网页同一个账号登录，数据自动同步
        </div>
        <a href="apk/ticebao-latest.apk" download style="text-decoration:none;">
            <div id="dl-ver-label" class="btn btn-primary btn-block" style="text-align:center;margin-top:12px;">⬇️ 下载安卓安装包 v${_appVersionLabel()}</div>
        </a>
        <div class="card" style="font-size:12px;line-height:1.8;color:#475569;background:#f8fafc;margin-top:10px;">
            💡 如果下载速度慢，可以多等一会儿，或者换用手机流量再试；App 内的「立即更新」已改成多线程下载，会明显更快。
        </div>
        <div class="card" style="font-size:12px;line-height:1.8;color:#b45309;background:#fffbeb;border:1px solid #fde68a;margin-top:10px;">
            ⚠️ 不要在微信里直接点下载，微信会拦截安装包。请按上面的方法用浏览器打开本页。
        </div>

        <div class="h2" style="margin-top:20px;">💻 电脑下载，再传到手机</div>
        <div class="card" style="font-size:13px;line-height:2;color:#334155;">
            如果手机上下载不了，可以在电脑上点上面的按钮下载，再传到手机：<br>
            <b>方式一（推荐）</b>：电脑微信打开「文件传输助手」，把 ticebao-latest.apk 拖进去发送，手机微信收到后点文件直接安装<br>
            <b>方式二</b>：用数据线连电脑，把文件复制到手机「Download」文件夹，再用手机文件管理点开安装
        </div>

        <div class="h2" style="margin-top:20px;">🍎 苹果手机怎么用</div>
        <div class="card" style="font-size:13px;line-height:2;color:#334155;">
            这个 App 只支持安卓。iPhone 直接用网页版，功能一样，数据互通：<br>
            <b>1.</b> 用 Safari 打开 ${location.origin}<br>
            <b>2.</b> 点底部中间的「分享」按钮（方框带向上箭头）<br>
            <b>3.</b> 往下滑，选「添加到主屏幕」，点「添加」<br>
            <b>4.</b> 桌面出现体测宝图标，点开全屏使用，和 App 没区别
        </div>

        <div class="card text-muted" style="font-size:12px;margin-top:20px;">
            安装遇到问题，把手机型号和错误截图发给管理员。
        </div>
    </div>`;
    setTimeout(function () {
        var el = document.getElementById('dl-qrcode');
        if (el && typeof QRCode !== 'undefined') {
            el.innerHTML = '';
            new QRCode(el, { text: location.origin + '/', width: 170, height: 170, colorDark: '#1e3a8a', colorLight: '#ffffff' });
        }
    }, 60);
}

// === 验证码流程 ===
async function sendOtp() {
    const email = document.getElementById('auth-email').value.trim();
    if (!email || !email.includes('@')) return toast('请输入有效邮箱', 'error');
    
    toast('⏳ 发送验证码中...', 'info');
    try {
        if (window.SB && SB.ready() && window.supabase) {
            const { error } = await supabase.auth.signInWithOtp({ email, shouldCreateUser: true });
            if (error) throw error;
        }
        state.signupEmail = email;
        state.signupStep = 1;
        toast('✅ 验证码已发送，请查收邮箱', 'success');
        renderAuth();
    } catch (e) {
        toast('发送失败: ' + e.message, 'error');
    }
}

async function verifyOtp() {
    const otp = document.getElementById('auth-otp').value.trim();
    if (!otp || otp.length < 4) return toast('请输入有效验证码', 'error');
    
    toast('⏳ 验证中...', 'info');
    try {
        if (window.SB && SB.ready() && window.supabase) {
            // 用 type: 'email' —— signInWithOtp 创建的 session 只能用 'email' 类型验证
            const { data, error } = await supabase.auth.verifyOtp({
                email: state.signupEmail,
                token: otp,
                type: 'email'
            });
            if (error) throw error;
            console.log('[体测宝] OTP 验证成功:', data);
        }
        state.signupStep = 2;
        toast('✅ 邮箱验证成功', 'success');
        renderAuth();
    } catch (e) {
        console.error('[体测宝] OTP 验证失败:', e);
        toast('验证码错误或已过期，请重试', 'error');
    }
}

async function resendOtp() {
    if (!state.signupEmail) { state.signupStep = 0; renderAuth(); return; }
    toast('⏳ 重新发送中...', 'info');
    try {
        if (window.SB && SB.ready() && window.supabase) {
            const { error } = await supabase.auth.signInWithOtp({ email: state.signupEmail, shouldCreateUser: true });
            if (error) throw error;
        }
        toast('✅ 已重新发送，请查收邮箱', 'success');
    } catch (e) {
        toast('发送失败: ' + e.message, 'error');
    }
}

async function finishSignup() {
    const p1 = document.getElementById('auth-password').value;
    const p2 = document.getElementById('auth-password2').value;
    if (p1.length < 6) return toast('密码至少 6 位', 'error');
    if (p1 !== p2) return toast('两次密码不一致', 'error');
    
    toast('⏳ 创建账号中...', 'info');
    try {
        // 必须确保 Supabase 就绪
        if (!window.SB || !SB.ready() || !window.supabase) {
            return toast('❌ 云端未连接，无法设置密码。请刷新页面重试。', 'error');
        }
        if (!state.signupEmail) {
            return toast('❌ 注册信息丢失，请重新注册。', 'error');
        }
        
        // 强制设置密码（必须成功！）
        const { error } = await supabase.auth.updateUser({ password: p1 });
        if (error) {
            console.error('[体测宝] 设置密码失败:', error);
            return toast('❌ 设置密码失败: ' + error.message, 'error');
        }
        console.log('[体测宝] ✅ 密码设置成功！', state.signupEmail);
        
        const email = state.signupEmail;
        state.authed = true;
        state.userEmail = email;
        state.userPlan = isTrialExpired() ? 'EXPIRED' : 'TRIAL';
        state.planExpires = null;
        LS.set('tb_auth', { email, plan: state.userPlan, expires: null });
        
        state.signupStep = 0;
        state.signupEmail = null;
        
        toast(`🎉 注册成功！${isTrialExpired() ? '试用已结束' : `免费使用到 ${TRIAL_END.toLocaleDateString('zh-CN')}`}`, 'success');
        navigate('home');
    } catch (e) {
        console.error('[体测宝] finishSignup 异常:', e);
        toast('注册失败: ' + e.message, 'error');
    }
}

// === 登录 ===
async function doSignIn() {
    const email = document.getElementById('auth-email').value.trim();
    const password = document.getElementById('auth-password').value;
    if (!email || !password) return toast('请填写完整', 'error');
    
    toast('⏳ 登录中...', 'info');
    try {
        let found = false, finalAuth = null, cloudError = null;
        
        // 确保 Supabase client 已初始化
        if (window.SB && !SB.ready()) {
            await SB.init();
        }
        
        // Supabase Auth（只要 client 存在就尝试，不管 RPC 是否通过）
        if (typeof supabase !== 'undefined' && supabase && supabase.auth) {
            try {
                const { data, error } = await supabase.auth.signInWithPassword({ email, password });
                if (!error && data.user) {
                    found = true;
                    finalAuth = { email: data.user.email, plan: 'TRIAL', expires: null };
                } else if (error) {
                    cloudError = error.message;
                }
            } catch (e) {
                cloudError = e.message;
            }
        } else {
            cloudError = '云端未连接';
        }
        
        // 本地降级（只在云端失败时走，且不校验密码，因为本地存的密码可能不准）
        if (!found) {
            const auth = LS.get('tb_auth', null);
            if (auth && auth.email === email) {
                finalAuth = auth;
                found = true;
                toast('⚠️ 云端未连接，使用本地缓存登录', 'info');
            }
        }
        
        if (!found) {
            // 错误提示区分两种情况
            if (cloudError) {
                return toast('登录失败: ' + cloudError, 'error');
            }
            return toast('邮箱或密码错误', 'error');
        }
        
        state.authed = true;
        state.userEmail = finalAuth.email;
        state.userPlan = finalAuth.plan;
        state.planExpires = finalAuth.expires;
        
        // 持久化登录状态（关键：微信内置浏览器关掉也能记住）
        LS.set('tb_auth', { email: finalAuth.email, plan: finalAuth.plan, expires: finalAuth.expires });
        
        // 重新判断是否到期
        if (finalAuth.plan === 'PERMANENT') {
            // 永不到期
        } else if (finalAuth.expires && new Date(finalAuth.expires) < new Date()) {
            state.userPlan = 'EXPIRED';
        } else if (isTrialExpired() && finalAuth.plan !== 'PERMANENT') {
            state.userPlan = 'EXPIRED';
        }
        
        toast('✅ 登录成功', 'success');
        // 登录后刷新 teacherUuid（从 auth session 取统一 user.id）
        if (window.SB) await SB.init();
        // 登录后立即同步云端数据（teacherUuid 已刷新为 auth user.id）
        if (window.SB && SB.ready()) {
            try {
                const sRes = await SB.syncStudents(state.students);
                const scRes = await SB.syncScores(state.scores);
                const aRes = await SB.syncAbsences(state.absences);
                
                // 🔄 Fallback：cloudSync 报错或空时，直接用 supabase 原始查询
                if (!sRes.data || sRes.status === 'error') {
                    try { const { data } = await supabase.from('students').select('*'); if (Array.isArray(data)) { state.students = _filterDeleted('students', data); saveStudents(); } } catch(e) {}
                } else { state.students = sRes.data; saveStudents(); }
                
                if (!scRes.data || scRes.status === 'error') {
                    try { const { data } = await supabase.from('scores').select('*'); if (Array.isArray(data)) { state.scores = _filterDeleted('scores', data); saveScores(); } } catch(e) {}
                } else { state.scores = scRes.data; saveScores(); }
                
                if (!aRes.data || aRes.status === 'error') {
                    try { const { data } = await supabase.from('absences').select('*'); if (Array.isArray(data)) { state.absences = _filterDeleted('absences', data); saveAbsences(); } } catch(e) {}
                } else { state.absences = aRes.data; saveAbsences(); }
                
                const total = state.students.length + state.scores.length + state.absences.length;
                if (total > 0) toast(`☁️ 已同步 ${total} 条数据`, 'success');
                // 开启实时推送：手机端一录，这里自动更新
                if (SB.startRealtime) SB.startRealtime(_applyLiveScore);
            } catch(e) { console.warn('登录后同步跳过:', e.message); }
        }
        navigate('home');
    } catch (e) {
        toast('登录失败', 'error');
    }
}

// === 忘记密码 ===
async function forgotPassword() {
    const email = prompt('📧 请输入您的注册邮箱，我们会发送重置密码链接：');
    if (!email || !email.includes('@')) return;
    
    toast('⏳ 发送中...', 'info');
    try {
        // 确保 Supabase client 已初始化（就算之前离线也再试一次）
        if (!window.SB || !SB.ready()) {
            await SB.init();
        }
        // 直接用 supabase 全局变量（supabase-config.js 里的 client）
        // 如果还是没连上，报明确的错
        if (typeof supabase === 'undefined' || supabase === null || !supabase.auth) {
            throw new Error('云端连接失败，请检查网络或稍后再试');
        }
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
            redirectTo: window.location.origin
        });
        if (error) throw error;
        toast('✅ 重置密码邮件已发送，请查收', 'success');
    } catch (e) {
        toast('发送失败: ' + (e.message || '请检查网络'), 'error');
    }
}

function doSignOut() {
    LS.del('tb_auth');
    state.authed = false;
    state.userEmail = null;
    state.userPlan = null;
    state.planExpires = null;
    state.signupStep = 0;
    state.signupEmail = null;
    if (window.supabase) supabase.auth.signOut().catch(() => {});
    toast('已退出登录', 'success');
    navigate('auth');
}

// ============================================
// 首页 + 导航
// ============================================
function renderPlanBadge() {
    if (!state.authed) return '<span class="badge badge-fail">未登录</span>';
    if (state.userPlan === 'PERMANENT') return '<span class="badge badge-excellent">👑 永久版</span>';
    if (state.userPlan === 'EXPIRED') return '<span class="badge badge-fail" style="cursor:pointer" onclick="addUpgradeModal()">⏰ 试用已结束 · 点击升级</span>';
    // TRIAL
    const days = trialDaysLeft();
    if (state.planExpires) {
        // 体验码（如 1 天）
        const exp = new Date(state.planExpires);
        const left = Math.max(0, Math.ceil((exp - new Date()) / 86400000));
        return `<span class="badge" style="background:#fef3c7;color:#92400e;">⏱ 体验还剩 ${left} 天</span>`;
    }
    return `<span class="badge" style="background:#fef3c7;color:#92400e;">⏱ 免费至 ${TRIAL_END.toLocaleDateString('zh-CN')}（剩 ${days} 天）</span>`;
}

function renderNav(active) {
    const cloudOnline = window.SB && SB.ready();
    const cloudStatus = cloudOnline 
        ? '<span class="badge badge-excellent" style="font-size:10px;">☁️ 云端</span>' 
        : '<span class="badge badge-pass" style="font-size:10px;">💻 本机</span>';
    const tabs = [
        { id: 'home', label: '🏠 首页' },
        { id: 'timer', label: '⏱️ 计时' },
        { id: 'rope', label: '🪢 跳绳' },
        { id: 'situp', label: '🤸 仰卧起坐' },
        { id: 'endurance', label: '🏃 耐力跑' },
        { id: 'height', label: '📏 身高体重' },
        { id: 'vital', label: '💨 肺活量' },
        { id: 'longjump', label: '🦘 跳远' },
        { id: 'sitflex', label: '📐 体前屈' },
        { id: 'rollcall', label: '📢 点名' },
        { id: 'students', label: '👥 名单' },
        { id: 'scores', label: '📝 成绩' },
        { id: 'analysis', label: '📊 分析' },
        { id: 'export', label: '📤 导出' },
    ];
    return `
    <div class="app-header">
        <div class="flex-between" style="margin-bottom:8px;">
            <div class="nav-title">🏃 体测宝 ${cloudStatus}</div>
            <div class="flex" style="gap:8px;">
                ${renderPlanBadge()}
                ${cloudOnline ? `<button class="btn btn-sm btn-ghost" onclick="manualSync()">☁️ 同步</button>` : ''}
                ${state.userPlan !== 'PERMANENT' ? `<button class="btn btn-sm" style="background:#fbbf24;color:#7c2d12;" onclick="addUpgradeModal()" title="输入激活码升级">🔑 激活</button>` : ''}
                <button class="btn btn-sm btn-ghost" onclick="doSignOut()" title="退出登录">👤</button>
                <button class="btn btn-sm btn-ghost" onclick="navigate('admin')" title="管理员后台">⚙️</button>
            </div>
        </div>
        <div class="app-nav">
            ${tabs.map(t => `<div class="nav-item ${active===t.id?'active':''}" onclick="navigate('${t.id}')">${t.label}</div>`).join('')}
        </div>
    </div>`;
}

// ============================================
// 公告栏
// ============================================
function renderAnnouncement() {
    // 系统动态信息（自动显示，不管自定义还是默认）
    const trialInfo = state.authed && state.userPlan === 'TRIAL'
        ? `<span style="opacity:0.9;">⏱ 免费至 <b>${TRIAL_END.toLocaleDateString('zh-CN')}</b>（剩 ${trialDaysLeft()} 天）</span>`
        : '';
    const expiredInfo = state.userPlan === 'EXPIRED'
        ? `<span style="color:#fecaca;">⏰ 试用已结束，请购买永久版解锁全部功能</span>`
        : '';
    
    // 管理员自定义公告（存 localStorage，留空则用默认）
    const custom = LS.get('tb_announcement', '');
    if (custom) {
        // 自定义公告支持占位符：{{剩余天数}} {{到期日期}} {{当前状态}}
        let html = custom
            .replace(/\{\{剩余天数\}\}/g, trialDaysLeft())
            .replace(/\{\{到期日期\}\}/g, TRIAL_END.toLocaleDateString('zh-CN'))
            .replace(/\{\{当前状态\}\}/g, state.userPlan === 'PERMANENT' ? '永久版' : (state.userPlan === 'EXPIRED' ? '试用已结束' : '免费试用'));
        html = formatAnnouncementText(html);
        
        // 自动追加系统信息行（如果公告里没写的话）
        const systemLine = (trialInfo || expiredInfo) && !custom.includes('{{剩余天数}}') && !custom.includes('到期') 
            ? `<br><span style="opacity:0.75;font-size:12px;">${trialInfo || expiredInfo}</span>`
            : '';
        
        return `
        <div class="announcement-bar" style="background:linear-gradient(135deg,#3b82f6,#1d4ed8);color:#dbeafe;padding:14px 18px;border-radius:10px;font-size:13px;line-height:1.8;">
            <div style="font-weight:700;margin-bottom:6px;display:flex;align-items:center;gap:6px;">📢 公告</div>
            ${html}${systemLine}
        </div>`;
    }
    
    // 默认公告
    const signupTip = state.authed && state.userPlan === 'TRIAL'
        ? `⏱ 免费使用至 <b>${TRIAL_END.toLocaleDateString('zh-CN')}</b>（剩余 ${trialDaysLeft()} 天）`
        : `✅ 注册即享免费试用至 <b>${TRIAL_END.toLocaleDateString('zh-CN')}</b>`;
    const expiredTip = state.userPlan === 'EXPIRED'
        ? `<span style="color:#fecaca;">⏰ 您的试用已结束，请购买永久版解锁全部功能</span><br>`
        : '';
    return `
    <div class="announcement-bar" style="background:linear-gradient(135deg,#fbbf24,#f59e0b);color:#7c2d12;padding:14px 18px;border-radius:10px;font-size:13px;line-height:1.8;">
        <div style="font-weight:700;margin-bottom:6px;display:flex;align-items:center;gap:6px;">📢 公告</div>
        ${expiredTip}
        ${signupTip}<br>
        💰 <b>购买永久版 / 技术支持</b>，请添加微信：<b style="font-size:15px;background:#7c2d12;color:#fef3c7;padding:2px 10px;border-radius:4px;display:inline-block;margin-top:2px;">pp33721</b>
    </div>`;
}

// 公告文本格式化：支持简单标记 + 自动美化
function formatAnnouncementText(text) {
    let html = text.replace(/\n/g, '<br>');
    // **文字** → 加粗
    html = html.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    // 自动识别微信号/pin码 → 胶囊高亮
    html = html.replace(/(pp\d+|\bwx[a-zA-Z0-9_]{4,}|微信[:：]\s*[a-zA-Z0-9_\u4e00-\u9fa5]{2,})/g, 
        '<b style="background:#1e3a8a;color:#93c5fd;padding:1px 8px;border-radius:4px;">$1</b>');
    // 自动识别金额 → 胶囊
    html = html.replace(/(\d+)\s*元/g, 
        '<b style="background:#1e3a8a;color:#fde68a;padding:1px 8px;border-radius:4px;">$1元</b>');
    // emoji 保持原样，自动加间距
    return html;
}

// 手动触发云端同步
async function manualSync() {
    if (!window.SB || !SB.ready()) return toast('当前离线，无法同步', 'error');
    toast('⏳ 正在同步到云端...', 'info');
    const sRes = await SB.syncStudents(state.students);
    const scRes = await SB.syncScores(state.scores);
    const aRes = await SB.syncAbsences(state.absences);
    // 用 merge 结果回写 state + 持久化
    if (sRes.data) { state.students = sRes.data; saveStudents(); }
    if (scRes.data) { state.scores = scRes.data; saveScores(); }
    if (aRes.data) { state.absences = aRes.data; saveAbsences(); }
    const total = (sRes.data?.length||0) + (scRes.data?.length||0) + (aRes.data?.length||0);
    toast(`☁️ 同步完成！共 ${total} 条数据`, 'success');
    renderNav(document.querySelector('.nav-item.active')?.getAttribute('onclick')?.match(/'(\w+)'/)?.[1] || 'home');
}

function renderHome() {
    window._entryReload = () => renderHome();
    document.getElementById('app').innerHTML = renderNav('home') + `
    <div class="container">
        ${renderAnnouncement()}
        ${renderAppBanner()}
        ${_classFilterBar()}
        ${_genderBar()}
        <div class="h2">📋 快速开始</div>
        <div class="card" style="background:linear-gradient(135deg,#2563eb,#1d4ed8);color:white;">
            <div style="font-size:18px;font-weight:600;">⏱️ 50米跑计时</div>
            <div style="font-size:13px;opacity:0.9;margin:6px 0 14px;">多跑道秒表，毫秒精度</div>
            <button class="btn btn-block" style="background:rgba(255,255,255,0.2);color:white;" onclick="navigate('timer')">开始计时 →</button>
        </div>
        <div class="grid-2">
            <div class="card" onclick="navigate('rope')" style="cursor:pointer;"><div style="font-size:24px;">🪢</div><div style="font-weight:600;margin-top:6px;">跳绳计数</div><div class="text-muted" style="font-size:12px;">60秒倒计时 + 手动点按</div></div>
            <div class="card" onclick="navigate('situp')" style="cursor:pointer;"><div style="font-size:24px;">🤸</div><div style="font-weight:600;margin-top:6px;">仰卧起坐（女生）</div><div class="text-muted" style="font-size:12px;">60秒计时 + 计数</div></div>
            <div class="card" onclick="navigate('endurance')" style="cursor:pointer;"><div style="font-size:24px;">🏃‍♂️</div><div style="font-weight:600;margin-top:6px;">耐力跑</div><div class="text-muted" style="font-size:12px;">800米/1000米计时</div></div>
            <div class="card" onclick="navigate('height')" style="cursor:pointer;"><div style="font-size:24px;">📏</div><div style="font-weight:600;margin-top:6px;">身高体重</div><div class="text-muted" style="font-size:12px;">自动计算 BMI</div></div>
            <div class="card" onclick="navigate('vital')" style="cursor:pointer;"><div style="font-size:24px;">💨</div><div style="font-weight:600;margin-top:6px;">肺活量</div><div class="text-muted" style="font-size:12px;">成绩录入</div></div>
            <div class="card" onclick="navigate('longjump')" style="cursor:pointer;"><div style="font-size:24px;">🦘</div><div style="font-weight:600;margin-top:6px;">立定跳远</div><div class="text-muted" style="font-size:12px;">成绩录入</div></div>
            <div class="card" onclick="navigate('pullup')" style="cursor:pointer;"><div style="font-size:24px;">💪</div><div style="font-weight:600;margin-top:6px;">引体向上</div><div class="text-muted" style="font-size:12px;">男生成绩录入</div></div>
            <div class="card" onclick="navigate('sitflex')" style="cursor:pointer;"><div style="font-size:24px;">📐</div><div style="font-weight:600;margin-top:6px;">坐位体前屈</div><div class="text-muted" style="font-size:12px;">成绩录入</div></div>
            <div class="card" onclick="navigate('rollcall')" style="cursor:pointer;"><div style="font-size:24px;">📢</div><div style="font-weight:600;margin-top:6px;">排队点名</div><div class="text-muted" style="font-size:12px;">语音播报名字</div></div>
        </div>
        <div class="h2" style="margin-top:24px;">📚 数据管理</div>
        <div class="card" onclick="navigate('students')" style="cursor:pointer;"><div class="flex-between"><div><div style="font-weight:600;">👥 学生名单</div><div class="text-muted" style="font-size:12px;">共 ${state.students.length} 名学生 · Excel 导入</div></div><span>→</span></div></div>
        <div class="card" onclick="navigate('analysis')" style="cursor:pointer;"><div class="flex-between"><div><div style="font-weight:600;">📊 成绩分析</div><div class="text-muted" style="font-size:12px;">查看评分、统计达标率</div></div><span>→</span></div></div>
        <div class="card" onclick="navigate('export')" style="cursor:pointer;"><div class="flex-between"><div><div style="font-weight:600;">📤 导出上报</div><div class="text-muted" style="font-size:12px;">21列标准 Excel · 直接上传国网体测网</div></div><span>→</span></div></div>
        <div class="card text-muted" style="font-size:12px;margin-top:24px;">💾 数据存储在本浏览器本地，换设备请用"导出"和"导入"功能迁移</div>
    </div>`;
    _applyHomeGuards();
}
// 首页项目按年级和性别置灰：不测的项目点击提示
function _applyHomeGuards() {
    const map = { rope: '一分钟跳绳', situp: '一分钟仰卧起坐', pullup: '仰卧起坐引体', endurance: '耐力跑', height: '身高', vital: '肺活量', longjump: '立定跳远', sitflex: '坐位体前屈' };
    document.querySelectorAll('#app .grid-2 > .card').forEach(card => {
        const oc = card.getAttribute('onclick') || '';
        const m = oc.match(/navigate\('(\w+)'\)/);
        if (!m || !map[m[1]]) return;
        if (!_homeAllowed(map[m[1]])) {
            card.classList.add('card-disabled');
            card.setAttribute('onclick', "toast('本年级没有这个测试项目','error')");
        }
    });
    const bannerBtn = document.querySelector('#app .card button');
    const timerCard = bannerBtn ? bannerBtn.closest('.card') : null;
    if (timerCard && !_homeAllowed('50米跑')) {
        timerCard.classList.add('card-disabled');
        bannerBtn.setAttribute('onclick', "toast('本年级没有这个测试项目','error')");
    }
}

function saveLS(collection, data) { LS.set('tb_' + collection, data); }
// 生成标准 UUID（匹配 Supabase 数据库的 uuid 类型）
function genUUID() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    // 回退方案
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

function addStudent(s) { s.id = genUUID(); const n = _normClass(s.grade, s.class_name); s.grade = n.grade; s.class_name = n.class_name; _unmarkStudentKey(s.name, _classOf(s)); state.students.push(s); saveStudents(); }
function deleteStudent(id) {
    const stu = state.students.find(s => s.id === id);
    const myScores = state.scores.filter(sc => sc.student_id === id);
    if (stu) _markStudentKey(stu.name, _classOf(stu));
    _markDel('students', id);
    _markDel('scores', myScores.map(sc => sc.id));
    myScores.forEach(sc => _markScoreKey(sc.student_id, sc.project));
    _markDel('absences', state.absences.filter(a => a.student_id === id).map(a => a.id));
    state.students = state.students.filter(s => s.id !== id); state.scores = state.scores.filter(sc => sc.student_id !== id); state.absences = state.absences.filter(a => a.student_id !== id); saveStudents(); saveScores(); saveAbsences();
    // 立即删云端，失败会明确提示原因
    if (window.SB && SB.ready() && typeof supabase !== 'undefined') {
        supabase.from('scores').delete().eq('student_id', id)
            .then(() => supabase.from('absences').delete().eq('student_id', id))
            .then(() => supabase.from('students').delete().eq('id', id))
            .then(({ error }) => {
                if (error) toast('云端删除失败：' + error.message, 'error');
                else toast('已从云端删除', 'success');
            })
            .catch(err => toast('云端删除失败：' + err.message, 'error'));
    }
}
function saveScore(studentId, project, value, unit = '') {
    // 重新录入就是恢复这一项，先取消业务键墓碑
    _unmarkScoreKey(studentId, project);
    // 同一学生同一项目旧记录被替换，旧 id 记入墓碑，避免云端旧行又被合并回来
    _markDel('scores', state.scores.filter(sc => sc.student_id === studentId && sc.project === project).map(sc => sc.id));
    state.scores = state.scores.filter(sc => !(sc.student_id === studentId && sc.project === project));
    state.scores.push({ id: genUUID(), student_id: studentId, project, value: parseFloat(value), unit, recorded_at: new Date().toISOString() });
    saveScores();
    // 请假补测：录了成绩就自动撤销对应请假记录
    if (state.absences.find(a => a.student_id === studentId && a.project === project)) {
        _markDel('absences', state.absences.filter(a => a.student_id === studentId && a.project === project).map(a => a.id));
        state.absences = state.absences.filter(a => !(a.student_id === studentId && a.project === project));
        saveAbsences();
    }
    // 身高体重请假联动撤销
    if (project === '身高' || project === '体重') {
        const hw = state.absences.find(a => a.student_id === studentId && a.project === '身高体重');
        if (hw) {
            // 两个都录了才撤销，只录一个不撤销
            const hasH = state.scores.find(s => s.student_id === studentId && s.project === '身高' && s.value);
            const hasW = state.scores.find(s => s.student_id === studentId && s.project === '体重' && s.value);
            if (hasH && hasW) {
                _markDel('absences', hw.id);
                state.absences = state.absences.filter(a => a !== hw);
                saveAbsences();
            }
        }
    }
}
function clearAll() { if (!confirm('确定要清空所有学生和成绩数据吗？此操作不可恢复！')) return; _markDel('students', state.students.map(s => s.id)); state.students.forEach(s => _markStudentKey(s.name, _classOf(s))); _markDel('scores', state.scores.map(s => s.id)); state.scores.forEach(s => _markScoreKey(s.student_id, s.project)); _markDel('absences', state.absences.map(a => a.id)); state.students = []; state.scores = []; state.absences = []; saveStudents(); saveScores(); saveAbsences(); toast('已清空', 'success'); renderHome(); }

// ============================================
// 50米跑多跑道秒表
// ============================================
// ====== 50米跑独立计时器状态 ======
let timerQueue = [];          // 时间队列
let timerClaimed = new Set(); // 本次计时已认领的学生（只算本轮，不会被历史成绩干扰）
let timerPhase = 'running';   // 'running' | 'claiming'
let targetLaneCount = 6;      // 目标道次数（3~8 可选）
let timerRafId = null;

// ====== 50米跑 UI（两阶段：计时中 → 认领中） ======
function renderTimer() {
    window._entryReload = () => renderTimer();
    const isClaim = timerPhase === 'claiming';
    const displayEl = document.getElementById('timer-display');
    document.getElementById('app').innerHTML = renderNav('timer') + `
    <div class="container">
        ${_classFilterBar()}
        ${_genderBar()}
        <div class="card">
            <div class="flex-between" style="margin-bottom:8px;">
                <div class="h2" style="margin:0;">⏱️ 50米跑计时</div>
                <select id="timer-lanes" class="input" style="width:90px;" onchange="changeLaneCount(this.value)">
                    <option value="3" ${targetLaneCount==3?'selected':''}>3 道</option>
                    <option value="4" ${targetLaneCount==4?'selected':''}>4 道</option>
                    <option value="5" ${targetLaneCount==5?'selected':''}>5 道</option>
                    <option value="6" ${targetLaneCount==6?'selected':''}>6 道</option>
                    <option value="7" ${targetLaneCount==7?'selected':''}>7 道</option>
                    <option value="8" ${targetLaneCount==8?'selected':''}>8 道</option>
                </select>
            </div>
            <div class="timer-display ${state.timerRunning?'running':''}" id="timer-display">00:00.00</div>
            ${!isClaim ? `
            <div class="timer-controls" style="grid-template-columns:1fr 1fr;">
                <button class="btn btn-primary big-btn" onclick="timerStart()" ${state.timerRunning?'disabled':''}>▶ 开始</button>
                <button class="btn btn-danger big-btn" onclick="timerPause()" ${!state.timerRunning?'disabled':''}>⏸ 暂停</button>
            </div>
            <div style="margin-top:16px;text-align:center;">
                <button class="end-capture-btn" onclick="timerCaptureQueue()" ${!state.timerRunning?'disabled':''}>
                    ⏺ 冲线！
                    <div style="font-size:14px;font-weight:400;margin-top:2px;">已记录 ${timerQueue.length} / ${targetLaneCount} 次</div>
                </button>
            </div>
            <div class="card" style="margin-top:16px;margin-bottom:0;background:#f0fdf4;border:1px solid #86efac;">
                <div style="font-size:13px;color:#15803d;font-weight:600;">✅ 时间队列</div>
                <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:6px;">
                    ${timerQueue.length === 0 ? `<span style="font-size:12px;color:#94a3b8;">点击大按钮记录（电脑空格键也可以）。按够 ${targetLaneCount} 次自动暂停</span>` : timerQueue.map((q,i) => `<span class="badge badge-good" style="font-size:12px;">#${i+1} ${q.display} <span onclick="timerRemoveQueue(${i})" style="cursor:pointer;color:#dc2626;font-weight:700;margin-left:4px;padding:0 2px;">×</span></span>`).join('')}
                </div>
            </div>
            ` : `
            <div style="background:#fef3c7;border:1px solid #fbbf24;padding:12px;border-radius:8px;margin-bottom:12px;">
                <div style="font-size:14px;font-weight:700;color:#92400e;">🎯 认领模式</div>
                <div style="font-size:12px;color:#92400e;margin-top:4px;">点每个学生后面的 ⏺，自动分配队列里的下一个时间给他。想给谁就给谁！</div>
            </div>
            <div class="flex" style="gap:6px;margin-bottom:12px;">
                <button class="btn btn-sm btn-ghost" onclick="timerBackToRun()">↩ 返回继续计时</button>
                <button class="btn btn-sm btn-success" onclick="timerFinishAll()">✅ 完成保存</button>
                <button class="btn btn-sm btn-danger" onclick="timerResetAll()">🔄 全部清空</button>
            </div>
            <div style="background:#f0fdf4;border:1px solid #86efac;padding:10px;border-radius:8px;margin-bottom:12px;">
                <div style="font-size:12px;color:#15803d;font-weight:600;">📋 时间队列（${timerQueue.length}个）· 点击学生⏺消耗下一个</div>
                <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px;">
                    ${timerQueue.map((q,i) => { const used = i < getTimerSavedCount(); return `<span class="badge ${used?'badge-pass':'badge-good'}" style="font-size:12px;">#${i+1} ${q.display}${used?' ✓':` <span onclick="timerRemoveQueue(${i})" style="cursor:pointer;color:#dc2626;font-weight:700;margin-left:4px;padding:0 2px;">×</span>`}</span>`; }).join('')}
                </div>
            </div>
            `}
        </div>
        ${!isClaim ? '' : `<div class="card"><div class="h2" style="margin-bottom:8px;">🎯 认领名单（点⏺分配时间）</div>${renderTimerClaimList()}</div>`}
    </div>`;
    document.onkeydown = (e) => { if (e.code === 'Space') { e.preventDefault(); if (!isClaim && state.timerRunning) timerCaptureQueue(); } };
}

function changeLaneCount(val) {
    const newCount = parseInt(val);
    if (timerQueue.length > 0 && !confirm(`改成 ${newCount} 道，当前队列 ${timerQueue.length} 个时间会保留。确定继续？`)) {
        renderTimer();
        return;
    }
    targetLaneCount = newCount;
    renderTimer();
}

function getTimerSavedCount() { return timerClaimed.size; }

function renderTimerClaimList() {
    if (state.students.length === 0) return '<div class="empty">请先导入学生名单</div>';
    const savedMap = {};
    state.scores.filter(sc => sc.project === '50米跑').forEach(sc => { savedMap[sc.student_id] = sc; });
    const usedCount = timerClaimed.size; // 只算本轮已认领，历史成绩不影响本轮认领
    
    const byClass = {};
    _getFilteredStudents().forEach(s => { const key = _classOf(s); (byClass[key] = byClass[key] || []).push(s); });
    
    return Object.entries(byClass).map(([cls, list]) => `
        <div class="group-header" style="font-size:13px;">${cls} (${list.length}人)</div>
        ${list.map(s => {
            const saved = savedMap[s.id];
            const canClaim = usedCount < timerQueue.length;
            return `<div class="end-row">
                <div class="end-name">
                    <span style="font-weight:600;">${s.name}</span>
                    <span style="font-size:11px;color:var(--text-muted);margin-left:4px;">${s.gender||''}</span>
                    ${saved ? `<span class="badge badge-pass" style="margin-left:6px;font-size:11px;">已认领</span>` : ''}
                    ${_absenceCell(s.id,'50米跑','timer')}
                </div>
                ${saved ? `<span style="font-family:monospace;font-weight:700;color:#059669;font-size:13px;">${saved.value.toFixed(2)}s</span><button class="btn btn-sm" style="padding:4px 8px;font-size:12px;margin-left:6px;" onclick="timerUnclaim('${s.id}')">撤销</button>` : `<button class="btn btn-sm btn-success" style="padding:6px 10px;font-size:13px;" onclick="timerClaimToStudent('${s.id}')" ${!canClaim?'disabled':''}>⏺ 认领</button>`}
            </div>`;
        }).join('')}
    `).join('');
}

function timerClaimToStudent(studentId) {
    const savedCount = getTimerSavedCount();
    if (savedCount >= timerQueue.length) return toast('队列时间不够了！', 'error');
    const student = state.students.find(s => s.id === studentId);
    if (!student) return;
    const q = timerQueue[savedCount];
    saveScore(studentId, '50米跑', q.seconds.toFixed(2), '秒');
    timerClaimed.add(studentId);
    toast(`队列#${savedCount+1} ${q.display} → ${student.name} ✓`, 'success');
    renderTimer();
}

function timerUnclaim(studentId) {
    const sc = state.scores.find(x => x.student_id === studentId && x.project === '50米跑');
    if (!sc) return;
    const seconds = Number(sc.value) || 0;
    const fromSession = timerClaimed.delete(studentId);
    _markDel('scores', sc.id);
    // 业务键墓碑：手机端即使还留着这条成绩，也同步不回来
    _markScoreKey(studentId, '50米跑');
    state.scores = state.scores.filter(x => !(x.student_id === studentId && x.project === '50米跑'));
    saveScores();
    if (fromSession) timerQueue.unshift({ seconds, display: seconds.toFixed(2) + 's' });
    if (window.SB && SB.ready() && typeof supabase !== 'undefined') {
        supabase.from('scores').delete().eq('student_id', studentId).eq('project', '50米跑').then(() => {}).catch(() => {});
    }
    toast(fromSession ? '已撤销认领，成绩回到队列最前面' : '已删除这条50米成绩', 'success');
    renderTimer();
}

function timerStart() {
    if (state.timerRunning) return;
    // 如果之前暂停过，从暂停处继续；否则重新开始
    if (!state.timerStartTime) { state.timerStartTime = performance.now(); state.timerPausedAt = 0; }
    else { state.timerStartTime = performance.now() - state.timerPausedAt; }
    state.timerRunning = true;
    // 开始新一轮计时时，清空旧队列
    timerQueue = [];
    timerClaimed = new Set();
    renderTimer();  // ⚠️ 关键：刷新按钮disabled状态（参照 enduranceStart 的写法）
    timerTick();
    beep(880, 250);
}

function timerTick() {
    if (!state.timerRunning) return;
    const elapsed = performance.now() - state.timerStartTime;
    const ms = elapsed % 1000, s = Math.floor(elapsed / 1000), mm = Math.floor(s / 60), ss = s % 60;
    const el = document.getElementById('timer-display');
    if (el) el.textContent = String(mm).padStart(2,'0') + ':' + String(ss).padStart(2,'0') + '.' + String(Math.floor(ms/10)).padStart(2,'0');
    timerRafId = requestAnimationFrame(timerTick);
}

function getCurrentTimerSeconds() {
    if (state.timerRunning) return (performance.now() - state.timerStartTime) / 1000;
    return state.timerPausedAt / 1000;
}

function timerPause() {
    state.timerRunning = false;
    if (timerRafId) cancelAnimationFrame(timerRafId);
    state.timerPausedAt = performance.now() - state.timerStartTime;
    // 如果有队列时间，自动进入认领模式
    if (timerQueue.length === 0) {
        renderTimer();
        return;
    }
    timerPhase = 'claiming';
    toast(`计时结束！共 ${timerQueue.length} 个冲线时间 → 请认领给学生`, 'success');
    renderTimer();
}

function timerReset() {
    state.timerRunning = false;
    if (timerRafId) cancelAnimationFrame(timerRafId);
    state.timerPausedAt = 0;
    state.timerStartTime = null;
    timerQueue = [];
    timerClaimed = new Set();
    const el = document.getElementById('timer-display');
    if (el) { el.textContent = '00:00.00'; el.classList.remove('running'); }
}

function timerCaptureQueue() {
    if (!state.timerRunning) return toast('先点"开始"！', 'error');
    const secs = getCurrentTimerSeconds();
    if (secs <= 0) return;
    const display = `${secs.toFixed(2)}s`;
    timerQueue.push({ seconds: secs, display });
    beep(800, 100);
    
    // 按够目标次数，自动暂停并进入认领模式
    if (timerQueue.length >= targetLaneCount) {
        toast(`已记录 ${timerQueue.length} 次（${targetLaneCount} 道已满），自动暂停！`, 'success');
        timerPause();
    } else {
        renderTimer();
    }
}

function timerBackToRun() {
    timerPhase = 'running';
    renderTimer();
}

function timerResetAll() {
    if (!confirm('确定要清空所有计时和50米跑成绩吗？此操作不可恢复！')) return;
    const removedScores = state.scores.filter(sc => sc.project === '50米跑');
    _markDel('scores', removedScores.map(sc => sc.id));
    removedScores.forEach(sc => _markScoreKey(sc.student_id, sc.project));
    _markDel('absences', state.absences.filter(a => a.project === '50米跑').map(a => a.id));
    state.scores = state.scores.filter(sc => sc.project !== '50米跑');
    state.absences = state.absences.filter(a => a.project !== '50米跑');
    saveScores(); saveAbsences();
    state.timerRunning = false;
    if (timerRafId) cancelAnimationFrame(timerRafId);
    state.timerPausedAt = 0;
    state.timerStartTime = null;
    timerQueue = [];
    timerClaimed = new Set();
    timerPhase = 'running';
    const el = document.getElementById('timer-display');
    if (el) { el.textContent = '00:00.00'; el.classList.remove('running'); }
    renderTimer();
    toast('已清空', 'success');
}

function timerFinishAll() {
    const savedCount = getTimerSavedCount();
    if (savedCount === 0) return toast('还没有认领任何成绩', 'error');
    if (savedCount < timerQueue.length && !confirm(`还有 ${timerQueue.length - savedCount} 个时间未分配，确定要结束吗？`)) return;
    toast(`✅ 完成！已保存 ${savedCount} 条50米跑成绩`, 'success');
    timerQueue = [];
    timerClaimed = new Set();
    timerPhase = 'running';
    state.timerPausedAt = 0;
    state.timerStartTime = null;
    const el = document.getElementById('timer-display');
    if (el) { el.textContent = '00:00.00'; el.classList.remove('running'); }
    renderTimer();
}

// 冲线多按了一次，删掉队列里多余的那条。已认领的不能删，避免后面的认领错位
function timerRemoveQueue(i) {
    if (i < 0 || i >= timerQueue.length) return;
    if (i < timerClaimed.size) return toast('已认领的时间不能删除', 'error');
    timerQueue.splice(i, 1);
    toast(`已删除第 ${i + 1} 个时间`, 'success');
    renderTimer();
}

// ============================================
// 跳绳
// ============================================
function renderRope() {
    window._entryReload = () => {
        const el = document.getElementById('rope-students');
        if (el) el.innerHTML = renderRopeStudents();
    };
    document.getElementById('app').innerHTML = renderNav('rope') + `
    <div class="container">
        ${_classFilterBar()}
        ${_genderBar()}
        <div class="card text-center">
            <div class="h2">🪢 一分钟跳绳</div>
            <div class="timer-display" id="rope-countdown" style="font-size:56px;">60</div>
            <div class="count-display" id="rope-count">0</div>
            <div class="timer-controls">
                <button class="btn btn-primary big-btn" onclick="ropeStart()">▶ 开始</button>
                <button class="btn btn-danger big-btn" onclick="ropeReset()">🔄 重置</button>
                <button class="btn btn-ghost big-btn" onclick="navigate('home')">← 返回</button>
            </div>
            <div class="count-buttons">
                <button class="count-btn plus" onclick="ropeCount(1)">+1</button>
                <button class="count-btn minus" onclick="ropeCount(-1)">-1</button>
            </div>
            <p class="text-muted" style="margin-top:12px;font-size:12px;">提示：按空格键也可以 +1</p>
        </div>
        <div class="card">
            <div class="h2">快速录入学生成绩</div>
            <div id="rope-students"></div>
        </div>
    </div>`;
    document.onkeydown = (e) => { if (e.code === 'Space') { e.preventDefault(); ropeCount(1); } };
    document.getElementById('rope-students').innerHTML = renderRopeStudents();
}
let ropeCountdown = 60;
function ropeStart() {
    if (state.countdownInterval) return;
    ropeCountdown = 60; state.countValue = 0;
    document.getElementById('rope-countdown').textContent = '60';
    document.getElementById('rope-count').textContent = '0';
    const timerEl = document.getElementById('rope-countdown');
    state.countdownInterval = setInterval(() => {
        ropeCountdown--; timerEl.textContent = ropeCountdown;
        if (ropeCountdown <= 10) { timerEl.classList.add('countdown'); beep(440, 150); }
        if (ropeCountdown <= 0) { clearInterval(state.countdownInterval); state.countdownInterval = null; beep(880, 300); beep(880, 300); beep(880, 500); toast(`时间到！共 ${state.countValue} 次`, 'success'); timerEl.classList.remove('countdown'); }
    }, 1000);
}
function ropeCount(delta) { state.countValue = Math.max(0, state.countValue + delta); document.getElementById('rope-count').textContent = state.countValue; }
function ropeReset() { if (state.countdownInterval) { clearInterval(state.countdownInterval); state.countdownInterval = null; } ropeCountdown = 60; state.countValue = 0; document.getElementById('rope-countdown').textContent = '60'; document.getElementById('rope-count').textContent = '0'; document.getElementById('rope-countdown').classList.remove('countdown'); }
function renderRopeStudents() {
    if (state.students.length === 0) return '<div class="empty">暂无学生，请先导入名单</div>';
    const byClass = {};
    _getFilteredStudents().forEach(s => { const key = _classOf(s); (byClass[key] = byClass[key] || []).push(s); });
    return Object.entries(byClass).map(([cls, list]) => `<div class="group-header">${cls}（${list.length}人）</div>${list.map(s => { const sc = state.scores.find(sc => sc.student_id === s.id && sc.project === '一分钟跳绳'); return `<div class="score-input-row"><div class="score-name">${s.name} <span style="font-size:12px;color:var(--text-muted);">${s.gender||''}</span></div>${_absenceCell(s.id,'一分钟跳绳','rope')}<input class="score-input-box" type="number" placeholder="次数" value="${sc?.value||''}" onchange="saveScore('${s.id}','一分钟跳绳',this.value,'次'); showLevel('${s.id}','一分钟跳绳',this.value);"><div class="score-level" id="qlevel-${s.id}-一分钟跳绳"></div></div>`; }).join('')}`).join('');
}
function showLevel(studentId, project, value, suppressDOM) {
    const student = state.students.find(s => s.id === studentId);
    if (!student) return null;
    const result = getScore(student.grade, student.gender, project, value);
    if (!result) return null;
    if (!suppressDOM) {
        const el = document.getElementById(`qlevel-${studentId}-${project}`);
        if (!el) return result.level;
        const badge = result.level === '优秀' ? 'badge-excellent' : result.level === '良好' ? 'badge-good' : result.level === '及格' ? 'badge-pass' : 'badge-fail';
        el.innerHTML = `<span class="badge ${badge}">${result.level} ${result.score}分</span>`;
    }
    return result.level;
}

// ============================================
// 仰卧起坐
// ============================================
function renderSitup() {
    window._entryReload = () => {
        const el = document.getElementById('situp-students');
        if (el) el.innerHTML = renderSitupStudents();
    };
    document.getElementById('app').innerHTML = renderNav('situp') + `
    <div class="container">
        ${_classFilterBar()}
        <div class="card text-center">
            <div class="h2">🤸 一分钟仰卧起坐（女生）</div>
            <div class="text-muted" style="font-size:12px;">本项目只显示女生名单</div>
            <div class="timer-display" id="situp-countdown" style="font-size:56px;">60</div>
            <div class="count-display" id="situp-count">0</div>
            <div class="timer-controls">
                <button class="btn btn-primary big-btn" onclick="situpStart()">▶ 开始</button>
                <button class="btn btn-danger big-btn" onclick="situpReset()">🔄 重置</button>
                <button class="btn btn-ghost big-btn" onclick="navigate('home')">← 返回</button>
            </div>
            <div class="count-buttons">
                <button class="count-btn plus" onclick="situpCount(1)">+1</button>
                <button class="count-btn minus" onclick="situpCount(-1)">-1</button>
            </div>
        </div>
        <div class="card"><div class="h2">快速录入（按名单顺序）</div><div id="situp-students">${renderSitupStudents()}</div></div>
    </div>`;
}
function renderSitupStudents() {
    if (state.students.length === 0) return '<div class="empty">暂无学生，请先导入名单</div>';
    const byClass = {};
    _getFilteredStudents().filter(s => s.gender === '女').forEach(s => { const key = _classOf(s); (byClass[key] = byClass[key] || []).push(s); });
    return Object.entries(byClass).map(([cls, list]) => `<div class="group-header">${cls}（${list.length}人）</div>${list.map(s => {
        const sc = state.scores.find(sc => sc.student_id === s.id && sc.project === '一分钟仰卧起坐');
        return `<div class="score-input-row"><div class="score-name">${s.name} <span style="font-size:12px;color:var(--text-muted);">${s.gender||''}</span></div>${_absenceCell(s.id,'一分钟仰卧起坐','situp')}<input class="score-input-box" type="number" placeholder="次数" value="${sc?.value||''}" onchange="saveScore('${s.id}','一分钟仰卧起坐',this.value,'次'); showLevel('${s.id}','一分钟仰卧起坐',this.value);"><div class="score-level" id="qlevel-${s.id}-一分钟仰卧起坐"></div></div>`;
    }).join('')}`).join('');
}
let situpInterval = null, situpCountdown = 60;
function situpStart() {
    if (situpInterval) return;
    situpCountdown = 60; state.countValue = 0;
    document.getElementById('situp-countdown').textContent = '60';
    document.getElementById('situp-count').textContent = '0';
    const timerEl = document.getElementById('situp-countdown');
    situpInterval = setInterval(() => { situpCountdown--; timerEl.textContent = situpCountdown; if (situpCountdown <= 10) { timerEl.classList.add('countdown'); beep(440, 150); } if (situpCountdown <= 0) { clearInterval(situpInterval); situpInterval = null; beep(880, 300); beep(880, 300); beep(880, 500); toast(`时间到！共 ${state.countValue} 次`, 'success'); timerEl.classList.remove('countdown'); } }, 1000);
}
function situpCount(delta) { state.countValue = Math.max(0, state.countValue + delta); document.getElementById('situp-count').textContent = state.countValue; }
function situpReset() { if (situpInterval) { clearInterval(situpInterval); situpInterval = null; } situpCountdown = 60; state.countValue = 0; document.getElementById('situp-countdown').textContent = '60'; document.getElementById('situp-count').textContent = '0'; document.getElementById('situp-countdown').classList.remove('countdown'); }

// ============================================
// 耐力跑（⏺大按钮连按 + 认领模式）
// ============================================
let enduranceQueue = []; let endurancePhase = 'running'; let enduranceType = '800米跑';
let enduranceRunning = false, enduranceStartTime = null, endurancePausedAt = 0, enduranceRafId = null;

// 耐力跑成绩统一存 '耐力跑'（导出时按性别自动分到 800/1000 列）
const ENDURANCE_PROJECT = '耐力跑';

function renderEndurance() {
    const isClaim = endurancePhase === 'claiming';
    document.getElementById('app').innerHTML = renderNav('endurance') + `
    <div class="container">
        <div class="card">
            <div class="flex-between" style="margin-bottom:8px;">
                <div class="h2" style="margin:0;">🏃 耐力跑计时</div>
                <select class="input" style="padding:6px;font-size:13px;" onchange="enduranceType=this.value;renderEndurance();">
                    <option value="800米跑" ${enduranceType==='800米跑'?'selected':''}>800米(女生)</option>
                    <option value="1000米跑" ${enduranceType==='1000米跑'?'selected':''}>1000米(男生)</option>
                </select>
            </div>
            <div class="timer-display ${enduranceRunning?'running':''}" id="endurance-display">00:00.00</div>
            ${!isClaim ? `
            <div class="timer-controls" style="grid-template-columns:1fr 1fr;">
                <button class="btn btn-primary big-btn" onclick="enduranceStart()" ${enduranceRunning?'disabled':''}>▶ 开始</button>
                <button class="btn btn-danger big-btn" onclick="endurancePause()" ${!enduranceRunning?'disabled':''}>⏸ 暂停</button>
            </div>
            <div style="margin-top:16px;text-align:center;">
                <button class="end-capture-btn" onclick="enduranceCaptureQueue()" ${!enduranceRunning?'disabled':''}>
                    ⏺ 冲线！
                    <div style="font-size:14px;font-weight:400;margin-top:2px;">已记录 ${enduranceQueue.length} 个</div>
                </button>
            </div>
            <div class="card" style="margin-top:16px;margin-bottom:0;background:#f0fdf4;border:1px solid #86efac;">
                <div style="font-size:13px;color:#15803d;font-weight:600;">✅ 时间队列</div>
                <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:6px;">
                    ${enduranceQueue.length === 0 ? '<span style="font-size:12px;color:#94a3b8;">点击大按钮记录（电脑空格键也可以）</span>' : enduranceQueue.map((q,i) => `<span class="badge badge-good" style="font-size:12px;">#${i+1} ${q.display} <span onclick="enduranceRemoveQueue(${i})" style="cursor:pointer;color:#dc2626;font-weight:700;margin-left:4px;padding:0 2px;">×</span></span>`).join('')}
                </div>
                ${enduranceQueue.length > 0 ? `<button class="btn btn-ghost btn-block btn-sm" style="margin-top:10px;" onclick="endurancePause()">⏸ 暂停 → 进入认领模式</button>` : ''}
            </div>
            ${renderSavedEnduranceList()}
            ` : `
            <div style="background:#fef3c7;border:1px solid #fbbf24;padding:12px;border-radius:8px;margin-bottom:12px;">
                <div style="font-size:14px;font-weight:700;color:#92400e;">🎯 认领模式</div>
                <div style="font-size:12px;color:#92400e;margin-top:4px;">点每个学生后面的 ⏺，自动分配队列里的下一个时间给他。想给谁就给谁！</div>
            </div>
            <div class="flex" style="gap:6px;margin-bottom:12px;">
                <button class="btn btn-sm btn-ghost" onclick="enduranceBackToRun()">↩ 返回继续计时</button>
                <button class="btn btn-sm btn-success" onclick="enduranceFinishAll()">✅ 完成保存</button>
                <button class="btn btn-sm btn-danger" onclick="enduranceResetAll()">🔄 全部清空</button>
            </div>
            <div style="background:#f0fdf4;border:1px solid #86efac;padding:10px;border-radius:8px;margin-bottom:12px;">
                <div style="font-size:12px;color:#15803d;font-weight:600;">📋 时间队列（${enduranceQueue.length}个）· 点击学生⏺消耗下一个</div>
                <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px;">
                    ${enduranceQueue.map((q,i) => { const used = i < getSavedCount(); return `<span class="badge ${used?'badge-pass':'badge-good'}" style="font-size:12px;">#${i+1} ${q.display}${used?' ✓':` <span onclick="enduranceRemoveQueue(${i})" style="cursor:pointer;color:#dc2626;font-weight:700;margin-left:4px;padding:0 2px;">×</span>`}</span>`; }).join('')}
                </div>
            </div>
            `}
        </div>
        ${!isClaim ? '' : `<div class="card"><div class="h2" style="margin-bottom:8px;">🎯 认领名单（点⏺分配时间）</div>${renderClaimStudentList()}</div>`}
    </div>`;
    document.onkeydown = (e) => { if (e.code === 'Space') { e.preventDefault(); if (!isClaim && enduranceRunning) enduranceCaptureQueue(); } };
}

function getSavedCount() { return state.scores.filter(sc => sc.project === ENDURANCE_PROJECT).length; }

function fmtEndurance(sec) {
    sec = parseFloat(sec) || 0;
    const total = Math.round(sec * 100);
    const mm = Math.floor(total / 6000);
    const ss = Math.floor((total % 6000) / 100);
    const cc = total % 100;
    return `${mm}'${String(ss).padStart(2,'0')}"${String(cc).padStart(2,'0')}`;
}

// 已录耐力跑成绩列表（进入页面就能看到历史成绩）
function renderSavedEnduranceList() {
    const saved = state.scores.filter(sc => sc.project === ENDURANCE_PROJECT);
    if (saved.length === 0) return '';
    const stuOf = id => state.students.find(x => x.id === id);
    return `<div class="card" style="margin-top:16px;background:#eff6ff;border:1px solid #93c5fd;">
        <div style="font-size:13px;color:#1e40af;font-weight:600;margin-bottom:8px;">📋 已录成绩（${saved.length} 人）</div>
        ${saved.map(sc => { const stu = stuOf(sc.student_id); return `<div class="end-row">
            <div class="end-name"><span style="font-weight:600;">${stu ? stu.name : '未知学生'}</span><span style="font-size:11px;color:var(--text-muted);margin-left:4px;">${stu ? (stu.gender||'') : ''}</span></div>
            <span style="font-family:monospace;font-weight:700;color:#1d4ed8;font-size:13px;">${fmtEndurance(sc.value)}</span>
            <button class="btn btn-sm btn-danger" style="padding:4px 8px;font-size:12px;margin-left:8px;" onclick="enduranceDeleteScore('${sc.id}')">删除</button>
        </div>`; }).join('')}
    </div>`;
}

function enduranceDeleteScore(scoreId) {
    if (!confirm('确定删除这条耐力跑成绩吗？')) return;
    _markDel('scores', scoreId); const _sc = state.scores.find(sc => sc.id === scoreId); if (_sc) _markScoreKey(_sc.student_id, _sc.project);
    state.scores = state.scores.filter(sc => sc.id !== scoreId);
    saveScores();
    toast('已删除', 'success');
    renderEndurance();
}

function renderClaimStudentList() {
    if (state.students.length === 0) return '<div class="empty">请先导入学生名单</div>';
    const savedMap = {};
    state.scores.filter(sc => sc.project === ENDURANCE_PROJECT).forEach(sc => { savedMap[sc.student_id] = sc; });
    const usedCount = Object.keys(savedMap).length;
    
    const byClass = {};
    const wantGender = enduranceType === '800米跑' ? '女' : '男';
    _getFilteredStudents().filter(s => (s.gender || '') === wantGender).forEach(s => { const key = _classOf(s); (byClass[key] = byClass[key] || []).push(s); });
    
    return Object.entries(byClass).map(([cls, list]) => `
        <div class="group-header" style="font-size:13px;">${cls} (${list.length}人)</div>
        ${list.map(s => {
            const saved = savedMap[s.id];
            const canClaim = usedCount < enduranceQueue.length;
            return `<div class="end-row">
                <div class="end-name">
                    <span style="font-weight:600;">${s.name}</span>
                    <span style="font-size:11px;color:var(--text-muted);margin-left:4px;">${s.gender||''}</span>
                    ${saved ? `<span class="badge badge-pass" style="margin-left:6px;font-size:11px;">已认领</span>` : ''}
                    ${_absenceCell(s.id,'耐力跑','endurance')}
                </div>
                ${saved ? (() => { const mm = Math.floor(saved.value/60), ss = Math.floor(saved.value%60); return `<span style="font-family:monospace;font-weight:700;color:#059669;font-size:13px;">${mm}'${String(ss).padStart(2,'0')}"</span>`; })() : `<button class="btn btn-sm btn-success" style="padding:6px 10px;font-size:13px;" onclick="claimToStudent('${s.id}')" ${!canClaim?'disabled':''}>⏺ 认领</button>`}
            </div>`;
        }).join('')}
    `).join('');
}

function claimToStudent(studentId) {
    const savedCount = getSavedCount();
    if (savedCount >= enduranceQueue.length) return toast('队列时间不够了！', 'error');
    const student = state.students.find(s => s.id === studentId);
    if (!student) return;
    const q = enduranceQueue[savedCount];
    saveScore(studentId, ENDURANCE_PROJECT, q.seconds.toFixed(2), '秒');
    toast(`队列#${savedCount+1} ${q.display} → ${student.name} ✓`, 'success');
    renderEndurance();
}

function enduranceBackToRun() { endurancePhase = 'running'; renderEndurance(); }

function enduranceResetAll() {
    if (!confirm('确定要清空所有计时和耐力跑成绩吗？此操作不可恢复！')) return;
    const removedScores = state.scores.filter(sc => sc.project === ENDURANCE_PROJECT);
    _markDel('scores', removedScores.map(sc => sc.id));
    removedScores.forEach(sc => _markScoreKey(sc.student_id, sc.project));
    _markDel('absences', state.absences.filter(a => a.project === '耐力跑').map(a => a.id));
    state.scores = state.scores.filter(sc => sc.project !== ENDURANCE_PROJECT);
    state.absences = state.absences.filter(a => a.project !== '耐力跑');
    saveScores(); saveAbsences();
    enduranceRunning = false;
    if (enduranceRafId) cancelAnimationFrame(enduranceRafId);
    endurancePausedAt = 0; enduranceStartTime = null;
    enduranceQueue = []; endurancePhase = 'running';
    renderEndurance();
    toast('已清空', 'success');
}

function enduranceStart() {
    if (enduranceRunning) return;
    if (!enduranceStartTime) { enduranceStartTime = performance.now(); endurancePausedAt = 0; }
    else { enduranceStartTime = performance.now() - endurancePausedAt; }
    enduranceRunning = true;
    enduranceQueue = [];
    renderEndurance();
    enduranceTick();
    beep(880, 250);
}
function enduranceTick() {
    if (!enduranceRunning) return;
    const elapsed = performance.now() - enduranceStartTime;
    const ms = elapsed % 1000, s = Math.floor(elapsed / 1000), mm = Math.floor(s / 60), ss = s % 60;
    const el = document.getElementById('endurance-display');
    if (el) el.textContent = String(mm).padStart(2,'0') + ':' + String(ss).padStart(2,'0') + '.' + String(Math.floor(ms/10)).padStart(2,'0');
    enduranceRafId = requestAnimationFrame(enduranceTick);
}
function getCurrentEnduranceSeconds() { if (enduranceRunning) return (performance.now() - enduranceStartTime) / 1000; return endurancePausedAt / 1000; }
function endurancePause() {
    enduranceRunning = false;
    if (enduranceRafId) cancelAnimationFrame(enduranceRafId);
    endurancePausedAt = performance.now() - enduranceStartTime;
    if (enduranceQueue.length === 0) return toast('计时暂停，但没有冲线记录', 'info');
    endurancePhase = 'claiming';
    toast(`计时结束！共 ${enduranceQueue.length} 个冲线时间 → 请认领给学生`, 'success');
    renderEndurance();
}
function enduranceCaptureQueue() {
    if (!enduranceRunning) return toast('先点"开始"！', 'error');
    const secs = getCurrentEnduranceSeconds();
    const mm = Math.floor(secs / 60), ss = Math.floor(secs % 60), cs = Math.floor((secs % 1) * 100);
    const display = `${mm}'${String(ss).padStart(2,'0')}"${String(cs).padStart(2,'0')}`;
    enduranceQueue.push({ seconds: secs, display });
    beep(800, 100);
    renderEndurance();
}
function enduranceFinishAll() {
    const savedCount = getSavedCount();
    if (savedCount === 0) return toast('还没有认领任何成绩', 'error');
    if (savedCount < enduranceQueue.length && !confirm(`还有 ${enduranceQueue.length - savedCount} 个时间未分配，确定要结束吗？`)) return;
    toast(`✅ 完成！已保存 ${savedCount} 条 ${enduranceType} 成绩`, 'success');
    enduranceRunning = false;
    enduranceQueue = []; endurancePhase = 'running'; endurancePausedAt = 0; enduranceStartTime = null;
    renderEndurance();
}

// 冲线多按了一次，删掉队列里多余的那条。已认领的不能删，避免后面的认领错位
function enduranceRemoveQueue(i) {
    if (i < 0 || i >= enduranceQueue.length) return;
    if (i < getSavedCount()) return toast('已认领的时间不能删除', 'error');
    enduranceQueue.splice(i, 1);
    toast(`已删除第 ${i + 1} 个时间`, 'success');
    renderEndurance();
}

// ============================================
// 身高体重 (BMI) 独立录入
// ============================================
function renderHeightEntry() {
    window._entryReload = _renderBMI;
    document.getElementById('app').innerHTML = renderNav('height') + `
    <div class="container">
        ${_classFilterBar()}
        ${_genderBar()}
        <div class="card">
            <div class="h2">📏 身高体重录入 (自动计算 BMI)</div>
            <div class="text-muted" style="font-size:12px;margin-top:4px;">按名单顺序录入，身高满3位自动跳到体重，体重输完自动跳到下一位。体重可直接输小数点（如 52.5），也可输三位数（525 也算 52.5）</div>
        </div>
        <div class="card" id="input-card"></div>
    </div>`;
    _renderBMI();
}
function _renderBMI() {
    const el = document.getElementById('input-card');
    if (!el) return;
    if (state.students.length === 0) { el.innerHTML = '<div class="empty">暂无学生，请先导入名单</div>'; return; }
    const byClass = {};
    _getFilteredStudents().forEach(s => { const key = _classOf(s); (byClass[key] = byClass[key] || []).push(s); });
    el.innerHTML = Object.entries(byClass).map(([cls, list]) => `<div class="group-header">${cls}</div>${list.map(s => {
        const scH = state.scores.find(sc => sc.student_id === s.id && sc.project === '身高');
        const scW = state.scores.find(sc => sc.student_id === s.id && sc.project === '体重');
        return `<div class="score-input-row">
            <div class="score-name">${s.name} <span style="font-size:12px;color:var(--text-muted);">${s.gender||''} · ${s.grade||''}</span></div>
            ${_absenceCell(s.id,'身高体重','height')}
            <input id="h-${s.id}" class="score-input-box ${scH&&scH.value!=null?'filled':''}" inputmode="numeric" placeholder="身高cm" value="${scH?.value??''}" style="width:85px;" oninput="_heightInput('${s.id}',this)" onchange="_heightCommit('${s.id}',this.value)">
            <input id="w-${s.id}" class="score-input-box ${scW&&scW.value!=null?'filled':''}" inputmode="decimal" placeholder="体重kg" value="${scW?.value??''}" style="width:85px;" oninput="_weightInput('${s.id}',this)" onchange="_weightCommit('${s.id}',this.value)">
            <span class="score-level" id="bmi-${s.id}"></span>
        </div>`;
    }).join('')}`).join('');
    state.students.forEach(s => { const hSc = state.scores.find(sc => sc.student_id === s.id && sc.project === '身高'); const wSc = state.scores.find(sc => sc.student_id === s.id && sc.project === '体重'); if (hSc && wSc) recalcBMI(s.id); });
}
function recalcBMI(studentId) {
    const student = state.students.find(s => s.id === studentId);
    const hSc = state.scores.find(sc => sc.student_id === studentId && sc.project === '身高');
    const wSc = state.scores.find(sc => sc.student_id === studentId && sc.project === '体重');
    const el = document.getElementById(`bmi-${studentId}`);
    if (!hSc || !wSc || !el) return;
    const result = calcBMI(student.grade, student.gender, { height: hSc.value, weight: wSc.value });
    if (result) { const badge = result.level === '正常' ? 'badge-good' : result.level === '低体重' ? 'badge-pass' : result.level === '超重' ? 'badge-warning' : 'badge-fail'; el.innerHTML = `<span class="badge ${badge}">BMI:${result.value}</span>`; }
}

// ============================================
// 实时推送：手机端录完，网站自动更新
// ============================================
function _applyLiveScore(payload) {
    const row = payload.new || payload.old;
    if (!row || !row.id) return;
    if (payload.eventType === 'DELETE') {
        state.scores = state.scores.filter(s => s.id !== row.id);
    } else {
        state.scores = state.scores.filter(s => s.id !== row.id);
        state.scores.push({
            id: row.id,
            student_id: row.student_id,
            project: row.project,
            value: parseFloat(row.value),
            unit: row.unit,
            level: row.level,
            score: row.score
        });
    }
    LS.set('tb_scores', state.scores);
    // 正在输入时不重绘，避免打断录入
    const ae = document.activeElement;
    if (ae && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName)) return;
    const v = window._liveView || 'home';
    const entryViews = ['height', 'vital', 'longjump', 'sitflex'];
    if (!entryViews.includes(v)) { navigate(v); return; }
    if (v === 'height') recalcBMI(row.student_id);
    else if (typeof showLevelBadge === 'function') showLevelBadge(row.student_id, row.project, row.value);
}

// ============================================
// 连续录入辅助（性别筛选、自动跳转、自动保存）
// ============================================
window._genderFilter = window._genderFilter || '全部';
window._entryTimers = window._entryTimers || {};

function _genderBar() {
    const g = window._genderFilter || '全部';
    return `<div style="display:flex;gap:6px;margin-bottom:10px;align-items:center;">
        <span style="font-size:13px;color:#1e40af;font-weight:600;">👫 性别：</span>
        ${['全部','男','女'].map(x => `<button class="btn btn-sm ${x===g?'btn-primary':'btn-ghost'}" onclick="window._genderFilter='${x}';window._entryReload&&window._entryReload();">${x}</button>`).join('')}
    </div>`;
}

function _jumpToNext(id, prefix) {
    const list = _getFilteredStudents();
    const i = list.findIndex(s => s.id === id);
    const nx = list[i + 1];
    if (nx) {
        const el = document.getElementById(prefix + '-' + nx.id);
        if (el) { el.focus(); el.select && el.select(); }
    }
}

function _heightInput(id, el) {
    const v = el.value.replace(/\D/g, '').slice(0, 3);
    el.value = v;
    el.classList.toggle('filled', !!v);
    if (v.length >= 3) {
        const w = document.getElementById('w-' + id);
        if (w) w.focus();
    }
}

function _heightCommit(id, val) {
    const v = String(val).replace(/\D/g, '');
    if (!v) return;
    saveScore(id, '身高', parseFloat(v), 'cm');
    recalcBMI(id);
    const el = document.getElementById('h-' + id);
    if (el) el.classList.add('filled');
}

function _weightValue(v) {
    const s = String(v).replace(/[。．]/g, '.').replace(/[^\d.]/g, '');
    if (!s) return NaN;
    if (s.includes('.')) {
        const n = parseFloat(s);
        return isNaN(n) ? NaN : Math.round(n * 10) / 10;
    }
    const n = parseInt(s, 10);
    if (isNaN(n)) return NaN;
    return s.length >= 3 ? n / 10 : n;
}

function _weightInput(id, el) {
    const had = !!state.scores.find(sc => sc.student_id === id && sc.project === '体重' && sc.value);
    // 允许小数点：全角小数点先转半角，只保留第一个小数点，整数最多3位、小数最多1位
    let raw = el.value.replace(/[。．]/g, '.').replace(/[^\d.]/g, '');
    const dot = raw.indexOf('.');
    if (dot !== -1) raw = raw.slice(0, dot + 1) + raw.slice(dot + 1).replace(/\./g, '');
    const parts = raw.split('.');
    const intPart = (parts[0] || '').slice(0, 3);
    let v = intPart;
    if (raw.includes('.')) v = intPart + '.' + (parts[1] || '').slice(0, 1);
    if (v === '.') v = '';
    el.value = v;
    el.classList.toggle('filled', !!v);
    clearTimeout(window._entryTimers['w' + id]);
    if (!v) return;
    const go = () => {
        _weightCommit(id, v);
        if (!had) _jumpToNext(id, 'h');
    };
    // 小数位已输入完，或整数满3位，立即保存并跳下一位；只输1~2位整数时等1.5秒（留时间输小数点）
    if (v.includes('.') && v.split('.')[1].length >= 1) go();
    else if (!v.includes('.') && v.length >= 3) go();
    else window._entryTimers['w' + id] = setTimeout(go, 1500);
}

function _weightCommit(id, val) {
    clearTimeout(window._entryTimers['w' + id]);
    const w = _weightValue(val);
    if (isNaN(w)) return;
    saveScore(id, '体重', w, 'kg');
    recalcBMI(id);
    const el = document.getElementById('w-' + id);
    if (el) el.classList.add('filled');
}

function _singleInput(id, project, navId, params, el) {
    const allowNeg = project === '坐位体前屈';
    let v = el.value;
    if (allowNeg) v = v.replace(/[^\d-]/g, '').replace(/(?!^)-/g, '').slice(0, 5);
    else v = v.replace(/\D/g, '').slice(0, 5);
    el.value = v;
    el.classList.toggle('filled', !!v);
    const had = !!state.scores.find(sc => sc.student_id === id && sc.project === project && sc.value);
    clearTimeout(window._entryTimers['s' + id + project]);
    if (!v || v === '-') return;
    const digits = v.replace('-', '').length;
    const go = (jump) => {
        _singleCommit(id, project, params.unit, v);
        if (jump && !had) _jumpToNext(id, 's');
    };
    if (digits >= params.autoJumpAt) go(true);
    else window._entryTimers['s' + id + project] = setTimeout(() => go(false), 800);
}

function _singleCommit(id, project, unit, val) {
    const v = String(val);
    let n;
    if (project === '坐位体前屈') {
        const neg = v.startsWith('-');
        const body = neg ? v.slice(1) : v;
        n = parseInt(body, 10);
        if (isNaN(n)) return;
        n = body.length >= 3 ? n / 10 : n;
        if (neg) n = -n;
    } else {
        n = parseFloat(v);
    }
    if (isNaN(n)) return;
    saveScore(id, project, n, unit);
    if (typeof showLevelBadge === 'function') showLevelBadge(id, project, n);
    const el = document.getElementById('s-' + id);
    if (el) el.classList.add('filled');
}

// ============================================
// 单项目通用录入（肺活量/跳远/坐位体前屈）
// ============================================
// 项目页顶部：该年级男女生的及格/良好/优秀成绩参考
function _scoreRefHtml(project, grade) {
    const tables = {
        '肺活量': ['表1-3', '表1-4'], '50米跑': ['表1-5', '表1-6'],
        '坐位体前屈': ['表1-7', '表1-8'], '一分钟跳绳': ['表1-9', '表1-10'],
        '立定跳远': ['表1-11', '表1-12'], '一分钟仰卧起坐': ['表1-13', '表1-14'],
        '仰卧起坐引体': ['表1-13', '表1-14'], '耐力跑': ['表1-15', '表1-16'],
        '50米×8往返跑': ['表1-15', '表1-16']
    };
    const pair = tables[project];
    if (!pair) return '';
    const smaller = ['50米跑', '50米×8往返跑', '耐力跑'].includes(project);
    const g = String(grade || '九年级');
    const fmt = v => {
        if (project === '耐力跑') {
            const m = Math.floor(v / 60), s = Math.round(v % 60);
            return m + "'" + String(s).padStart(2, '0') + '"';
        }
        return String(Math.round(v * 10) / 10);
    };
    const line = (genderName, key) => {
        const t = resolveScoringTable(key);
        if (!t) return '';
        const rows = t.map(r => ({ level: r['等级'], th: parseScoreCell(r[g]) })).filter(r => !isNaN(r.th));
        if (!rows.length) return '';
        const edgeOf = lv => {
            const a = rows.filter(r => r.level === lv).map(r => r.th);
            if (!a.length) return null;
            return smaller ? Math.max(...a) : Math.min(...a);
        };
        const pass = edgeOf('及格'), good = edgeOf('良好'), exc = edgeOf('优秀');
        const op = smaller ? '≤' : '≥';
        const parts = [];
        if (pass != null) parts.push(`及格${op}${fmt(pass)}`);
        if (good != null) parts.push(`良好${op}${fmt(good)}`);
        if (exc != null) parts.push(`优秀${op}${fmt(exc)}`);
        if (!parts.length) return '';
        return `<div style="margin-top:4px;"><b style="color:#1e293b;">${genderName}生</b>　${parts.join('　·　')}</div>`;
    };
    const mLine = line('男', pair[0]);
    const fLine = line('女', pair[1]);
    if (!mLine && !fLine) return '';
    return `<div class="card" style="padding:10px 12px;background:#f8fafc;border:1px solid #e2e8f0;">
        <div style="font-size:12px;font-weight:700;color:#1e293b;">📏 ${g}评分参考</div>
        <div style="font-size:12px;color:#475569;line-height:1.9;margin-top:2px;">${mLine}${fLine}</div>
        <div style="font-size:11px;color:#94a3b8;margin-top:4px;">数字是达到该等级的最低要求，成绩越好分数越高；50 米和耐力跑是越小越好</div>
    </div>`;
}
function renderSingleEntry(project, navId, unit, opts) {
    opts = opts || {};
    const label = opts.label || project;
    window._entryReload = () => _renderSingle(project, unit, navId, opts);
    const iconMap = { '肺活量': '💨', '立定跳远': '🦘', '坐位体前屈': '📐', '50米×8往返跑': '🔁', '仰卧起坐引体': '💪' };
    const icon = iconMap[project] || '📝';
    document.getElementById('app').innerHTML = renderNav(navId) + `
    <div class="container">
        ${_classFilterBar()}
        ${_genderBar()}
        ${_scoreRefHtml(project, (_getFilteredStudents()[0] || state.students[0] || {}).grade)}
        <div class="card">
            <div class="h2">${icon} ${label} 成绩录入</div>
            <div class="text-muted" style="font-size:12px;margin-top:4px;">单位：${unit} · 按名单顺序录入，输完自动跳到下一位</div>
        </div>
        <div class="card" id="input-card"></div>
    </div>`;
    _renderSingle(project, unit, navId, opts);
}
function _renderSingle(project, unit, navId, opts) {
    opts = opts || {};
    const el = document.getElementById('input-card');
    if (!el) return;
    if (state.students.length === 0) { el.innerHTML = '<div class="empty">暂无学生，请先导入名单</div>'; return; }
    const byClass = {};
    _getFilteredStudents()
        .filter(s => !opts.onlyGender || s.gender === opts.onlyGender)
        .forEach(s => { const key = _classOf(s); (byClass[key] = byClass[key] || []).push(s); });
    el.innerHTML = Object.entries(byClass).map(([cls, list]) => `<div class="group-header">${cls}</div>${list.map(s => {
        const sc = state.scores.find(sc => sc.student_id === s.id && sc.project === project);
        const autoJumpAt = project === '肺活量' ? 4 : 3;
        return `<div class="score-input-row">
            <div class="score-name">${s.name} <span style="font-size:12px;color:var(--text-muted);">${s.gender||''} · ${s.grade||''}</span></div>
            ${_absenceCell(s.id, project, navId || '')}
            <input id="s-${s.id}" class="score-input-box ${sc&&sc.value!=null?'filled':''}" inputmode="numeric" placeholder="${unit}" value="${sc?.value??''}" oninput="_singleInput('${s.id}','${project}','${navId}',{unit:'${unit}',autoJumpAt:${autoJumpAt}},this)" onchange="_singleCommit('${s.id}','${project}','${unit}',this.value)">
            <span class="score-level" id="sl-${s.id}-${project}"></span>
        </div>`;
    }).join('')}`).join('');
    state.students.forEach(s => { const sc = state.scores.find(sc => sc.student_id === s.id && sc.project === project); if (sc) showLevelBadge(s.id, project, sc.value); });
}
function showLevelBadge(studentId, project, value) {
    const el = document.getElementById(`sl-${studentId}-${project}`);
    if (!el) return;
    if (value === null || value === undefined || value === '') { el.innerHTML = ''; return; }
    const student = state.students.find(s => s.id === studentId);
    if (!student) return;
    // 评分逻辑复用 showLevel
    const level = showLevel(studentId, project, value, true);
    if (level) {
        const badge = level === '优秀' || level === '满分' ? 'badge-excellent' : level === '良好' ? 'badge-good' : level === '及格' || level === '通过' ? 'badge-pass' : 'badge-fail';
        el.innerHTML = `<span class="badge ${badge}">${level}</span>`;
    }
}

// ============================================
// 学生名单 + Excel 导入导出
// ============================================
function renderStudents() {
    document.getElementById('app').innerHTML = renderNav('students') + `
    <div class="container">
        <div class="card">
            <div class="flex-between" style="margin-bottom:12px;">
                <div class="h2" style="margin:0;">👥 学生名单 (${state.students.length})</div>
                <div class="flex" style="gap:8px;">
                    <button class="btn btn-sm btn-ghost" onclick="downloadTemplate()">📥 模板</button>
                    <label class="btn btn-sm btn-primary" style="cursor:pointer;">📂 导入<input type="file" accept=".xlsx,.xls" onchange="importExcel(this.files[0])" style="display:none;"></label>
                </div>
            </div>
        </div>
        <div id="students-list"></div>
    </div>`;
    const el = document.getElementById('students-list');
    if (state.students.length === 0) { el.innerHTML = '<div class="card empty">📋 还没有学生名单<br><span style="font-size:12px;">点"模板"下载，填好后点"导入"</span></div>'; return; }
    const byClass = {};
    _getFilteredStudents().forEach(s => { const key = _classOf(s); (byClass[key] = byClass[key] || []).push(s); });
    el.innerHTML = Object.entries(byClass).map(([cls, list]) => `<div class="card"><div class="flex-between" style="margin-bottom:8px;"><div class="h2" style="margin:0;">${cls} <span style="font-size:14px;color:var(--text-muted);">(${list.length}人)</span></div><button class="btn btn-sm btn-danger" data-cls="${cls}" onclick="deleteClass(this.dataset.cls)">删除班级</button></div>${list.map(s => `<div class="student-row"><div class="student-info"><div class="name">${s.name}</div><div class="meta">${s.gender||''} ${s.student_id||''}</div></div><button class="btn btn-sm btn-ghost" onclick="deleteStudent('${s.id}');renderStudents();">删除</button></div>`).join('')}</div>`).join('');
}
function deleteClass(label) {
    const ids = state.students.filter(s => _classOf(s) === label).map(s => s.id);
    if (ids.length === 0) { toast('这个班已经没有学生了', 'error'); return; }
    if (!confirm(`确认删除「${label}」以及该班 ${ids.length} 名学生和他们的成绩吗？`)) return;
    state.students.filter(s => ids.includes(s.id)).forEach(s => _markStudentKey(s.name, _classOf(s)));
    _markDel('students', ids);
    const myScores = state.scores.filter(sc => ids.includes(sc.student_id));
    _markDel('scores', myScores.map(sc => sc.id));
    myScores.forEach(sc => _markScoreKey(sc.student_id, sc.project));
    _markDel('absences', state.absences.filter(a => ids.includes(a.student_id)).map(a => a.id));
    state.students = state.students.filter(s => !ids.includes(s.id));
    state.scores = state.scores.filter(sc => !ids.includes(sc.student_id));
    state.absences = state.absences.filter(a => !ids.includes(a.student_id));
    saveStudents(); saveScores(); saveAbsences();
    toast(`已删除 ${label}，共 ${ids.length} 人`, 'success');
    renderStudents();
}
function downloadTemplate() {
    const ws = XLSX.utils.aoa_to_sheet([
        ['姓名','性别','年级','班级','学籍号','民族'],
        ['张三','男','四年级','1班','2024010001','汉族'],
        ['李四','女','四年级','1班','2024010002','汉族']
    ]);
    ws['!cols'] = [{wch:10},{wch:6},{wch:10},{wch:6},{wch:15},{wch:6}];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '学生名单');
    XLSX.writeFile(wb, '体测宝_导入模板.xls', { bookType: 'biff8' });
    toast('模板已下载', 'success');
}
function importExcel(file) {
    const reader = new FileReader();
    reader.onload = function(e) {
        try {
            const wb = XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
            const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
            // 已存在的学生按「班级 + 姓名」识别，重复上传只补新人，不会重复添加
            const seen = new Set();
            state.students.forEach(s => seen.add(_classOf(s) + '|' + s.name));
            const existSid = new Set(state.students.filter(s => s.student_id).map(s => s.student_id));
            let added = 0, skipped = 0;
            rows.forEach(row => {
                const name = String(row['姓名'] || '').trim();
                if (!name) return;
                const cls = _normClass(row['年级'], row['班级'] || row['班级名称']);
                const key = `${cls.grade}${cls.class_name || '未分班'}|${name}`;
                const sid = String(row['学籍号'] || '').trim();
                if (seen.has(key) || (sid && existSid.has(sid))) { skipped++; return; }
                state.students.push({
                    id: genUUID(),
                    name,
                    gender: String(row['性别'] || '').trim(),
                    grade: cls.grade,
                    class_name: cls.class_name,
                    student_id: sid,
                    ethnicity: String(row['民族'] || '').trim()
                });
                _unmarkStudentKey(name, `${cls.grade}${cls.class_name || '未分班'}`);
                seen.add(key);
                if (sid) existSid.add(sid);
                added++;
            });
            if (added > 0) saveStudents();
            toast(`导入完成：新增 ${added} 人${skipped ? `，跳过已存在 ${skipped} 人` : ''}`, 'success');
            renderStudents();
        } catch (err) { toast('导入失败：' + err.message, 'error'); }
    };
    reader.readAsArrayBuffer(file);
}

// ============================================
// 成绩分析
// ============================================
// ============================================
// 训练/饮食建议知识库已独立到 advice-knowledge.js（window.TCB_ADVICE）
// 校准建议内容时只改那个文件即可
// ============================================
const TRAINING_ADVICE = (window.TCB_ADVICE && window.TCB_ADVICE.training) || {};
const DIET_ADVICE = (window.TCB_ADVICE && window.TCB_ADVICE.diet) || {};

// 分析工具：给单个学生算全部项目等级
function analyzeStudent(student) {
    const projects = ['肺活量','50米跑','坐位体前屈','一分钟跳绳','一分钟仰卧起坐','50米×8往返跑','立定跳远','耐力跑','仰卧起坐引体'];
    const results = [];
    for (const p of projects) {
        if (!(GRADE_MAP[student.grade]?.projects || []).some(gp => gp === p || (gp==='BMI'))) {
            // 年级没这个项目就跳过（耐力跑兼容 50×8）
            if (!(p === '耐力跑' && (GRADE_MAP[student.grade]?.projects||[]).includes('50米×8往返跑'))) continue;
        }
        const sc = state.scores.find(x => x.student_id === student.id && x.project === p);
        if (!sc) continue;
        const r = getScore(student.grade, student.gender, p, sc.value);
        if (r) results.push({ project: p, value: sc.value, level: r.level, score: r.score });
    }
    // BMI
    const hSc = state.scores.find(x => x.student_id === student.id && x.project === '身高');
    const wSc = state.scores.find(x => x.student_id === student.id && x.project === '体重');
    let bmi = null;
    if (hSc && wSc) bmi = calcBMI(student.grade, student.gender, { height: hSc.value, weight: wSc.value });
    return { results, bmi };
}

// ============================================
// 成绩管理：查看 / 删除 / 补录
// ============================================
const SCORE_UNITS = {
    '身高': 'cm', '体重': 'kg', '肺活量': 'ml', '50米跑': '秒', '坐位体前屈': 'cm',
    '一分钟跳绳': '次', '一分钟仰卧起坐': '次', '50米×8往返跑': '秒', '立定跳远': 'cm',
    '耐力跑': '秒', '仰卧起坐引体': '次'
};
function _scoreProjects(s) {
    const list = ['身高', '体重'];
    const st = _stageOf(s.grade);
    if (st === 'j') {
        ['肺活量', '50米跑', '立定跳远', '坐位体前屈', '耐力跑'].forEach(p => list.push(p));
        list.push(s.gender === '男' ? '仰卧起坐引体' : '一分钟仰卧起坐');
    } else {
        ['肺活量', '50米跑', '坐位体前屈', '一分钟跳绳'].forEach(p => list.push(p));
        if (st === 'p34' || st === 'p56') list.push('一分钟仰卧起坐');
        if (st === 'p56') list.push('50米×8往返跑');
    }
    return list;
}
function _scoreLabel(p, s) {
    if (p === '仰卧起坐引体') return s.gender === '男' ? '引体向上' : '一分钟仰卧起坐';
    if (p === '耐力跑') return '耐力跑（800/1000米）';
    return p;
}
function renderScoresManage() {
    window._entryReload = () => renderScoresManage();
    document.getElementById('app').innerHTML = renderNav('scores') + `
    <div class="container">
        ${_classFilterBar()}
        ${_genderBar()}
        <div class="card">
            <div class="h2">📝 成绩查看 / 删除 / 补录</div>
            <div class="text-muted" style="font-size:12px;">直接改数字就是补录或修改；点右侧 🗑 删除这一项；删除和补录都会同步到手机</div>
        </div>
        <div id="score-manage-list"></div>
    </div>`;
    renderScoreManageList();
}
function renderScoreManageList() {
    const el = document.getElementById('score-manage-list');
    if (!el) return;
    if (state.students.length === 0) { el.innerHTML = '<div class="card"><div class="empty">请先导入学生名单</div></div>'; return; }
    const list = _getFilteredStudents();
    if (list.length === 0) { el.innerHTML = '<div class="card"><div class="empty">当前筛选没有学生</div></div>'; return; }
    const byClass = {};
    list.forEach(s => { const key = `${s.grade || ''}${s.class_name || '未分班'}`; (byClass[key] = byClass[key] || []).push(s); });
    el.innerHTML = Object.entries(byClass).map(([cls, arr]) => `
        <div class="card">
            <div class="group-header" style="margin-top:0;">${cls}（${arr.length}人）</div>
            ${arr.map(s => {
                const projects = _scoreProjects(s);
                const done = projects.filter(p => state.scores.some(sc => sc.student_id === s.id && sc.project === p && sc.value !== '' && sc.value !== null)).length;
                return `<div style="padding:10px 0;border-bottom:1px solid #e5e7eb;">
                    <div style="font-weight:700;font-size:14px;">${s.name}
                        <span style="font-size:11px;color:var(--text-muted);font-weight:400;">${s.gender || ''}</span>
                        <span class="badge badge-pass" style="font-size:10px;margin-left:6px;">已录 ${done}/${projects.length}</span>
                    </div>
                    ${projects.map(p => {
                        const sc = state.scores.find(x => x.student_id === s.id && x.project === p);
                        const unit = SCORE_UNITS[p] || '';
                        const isTime = p === '耐力跑' || p === '50米×8往返跑';
                        const val = sc && sc.value !== null && sc.value !== undefined ? (isTime ? fmtEndurance(sc.value) : sc.value) : '';
                        return `<div class="score-input-row" style="padding:6px 0;">
                            <div class="score-name" style="font-size:13px;">${_scoreLabel(p, s)} <span style="font-size:11px;color:var(--text-muted);">${unit}</span></div>
                            <input class="score-input-box ${val !== '' ? 'filled' : ''}" inputmode="decimal" placeholder="未录" value="${val}"
                                onchange="scoreManageSave('${s.id}','${p}',this.value,'${unit}')">
                            <span class="score-level" id="sl-${s.id}-${p}"></span>
                            ${sc ? `<button class="btn btn-sm btn-ghost" style="padding:4px 8px;font-size:12px;color:#dc2626;" onclick="deleteScoreById('${sc.id}')">🗑</button>` : '<span style="width:34px;"></span>'}
                        </div>`;
                    }).join('')}
                </div>`;
            }).join('')}
        </div>`).join('');
    list.forEach(s => _scoreProjects(s).forEach(p => {
        const sc = state.scores.find(x => x.student_id === s.id && x.project === p);
        if (sc && sc.value !== '' && sc.value !== null) showLevelBadge(s.id, p, sc.value);
    }));
}
function scoreManageSave(studentId, project, value, unit) {
    let v = String(value).trim();
    if (!v) return;
    if (project === '耐力跑' || project === '50米×8往返跑') {
        const t = v.replace(/[’′]/g, "'").replace(/[“”]/g, '"').replace(/:/g, "'");
        let m = t.match(/^(\d+)'(\d{1,2})"(\d{1,2})$/);
        if (m) v = String(Number(m[1]) * 60 + Number(m[2]) + Number(m[3].padEnd(2, '0')) / 100);
        else {
            m = t.match(/^(\d+)'(\d{1,2}(?:\.\d+)?)"?$/);
            if (m) v = String(Number(m[1]) * 60 + Number(m[2]));
        }
    }
    saveScore(studentId, project, v, unit);
    toast('已保存，正在同步', 'success');
    renderScoreManageList();
}
function deleteScoreById(id) {
    const sc = state.scores.find(x => x.id === id);
    if (!sc) return;
    const stu = state.students.find(s => s.id === sc.student_id);
    if (!confirm(`确定删除 ${stu ? stu.name : ''} 的「${sc.project}」成绩吗？`)) return;
    _markDel('scores', id);
    _markScoreKey(sc.student_id, sc.project);
    state.scores = state.scores.filter(x => x.id !== id);
    saveScores();
    toast('已删除，并会从云端移除', 'success');
    // 立即从云端删除这个学生的这一项（连重复行一起清掉），失败会提示原因
    if (window.SB && SB.ready() && typeof supabase !== 'undefined') {
        supabase.from('scores').delete().eq('student_id', sc.student_id).eq('project', sc.project)
            .then(({ error }) => {
                if (error) toast('云端删除失败：' + error.message, 'error');
                else toast('已删除并同步云端', 'success');
            })
            .catch(err => toast('云端删除失败：' + err.message, 'error'));
    }
    renderScoreManageList();
}

function renderAnalysis() {
    window._analysisClass = window._analysisClass || '全部';
    const classes = _getAllClasses();
    // 统计（按班级筛选）
    const stu = window._analysisClass === '全部' ? state.students : state.students.filter(s => _classOf(s) === window._analysisClass);
    const stuIds = new Set(stu.map(s => s.id));
    let levels = { '优秀': 0, '良好': 0, '及格': 0, '不及格': 0 }, projectStats = {};
    for (let sc of state.scores) {
        if (!stuIds.has(sc.student_id) || sc.project === '身高' || sc.project === '体重') continue;
        const student = state.students.find(s => s.id === sc.student_id);
        if (!student) continue;
        const result = getScore(student.grade, student.gender, sc.project, sc.value);
        if (result) {
            levels[result.level] = (levels[result.level]||0) + 1;
            const ps = projectStats[sc.project] = projectStats[sc.project] || { total: 0, pass: 0, levels: { '优秀':0,'良好':0,'及格':0,'不及格':0 } };
            ps.total++; ps.levels[result.level] = (ps.levels[result.level]||0)+1;
            if (result.level !== '不及格') ps.pass++;
        }
    }
    const total = Object.values(levels).reduce((a,b)=>a+b,0);
    const passRate = total > 0 ? ((levels['优秀']+levels['良好']+levels['及格'])/total*100) : 0;
    const excRate = total > 0 ? (levels['优秀']/total*100) : 0;

    // ===== 优良率看板（按官方总分计算，只统计项目录完的学生）=====
    const targetGood = _targetGoodRate();
    const wtList = stu.map(s => ({ s, wt: _weightedTotal(s) }));
    const judged = wtList.filter(x => x.wt.complete);
    const goodCount = judged.filter(x => x.wt.total >= 80).length;
    const goodRate = judged.length ? (goodCount / judged.length * 100) : 0;
    const missingCount = wtList.length - judged.length;
    const needGood = Math.ceil(targetGood / 100 * judged.length - 1e-9);
    const goodGap = Math.max(0, needGood - goodCount);
    const belowGood = judged.filter(x => x.wt.total < 80).sort((a, b) => b.wt.total - a.wt.total);
    const candidates = belowGood.slice(0, 20);
    const maxRate = judged.length ? ((goodCount + belowGood.length) / judged.length * 100) : 0;
    const goodRateColor = goodRate >= targetGood ? '#16a34a' : '#dc2626';
    const editCounts = _scoreEditCounts();
    const editLog = _loadScoreEdits();

    // 各项目达标率排序（薄弱在前）
    const projSorted = Object.entries(projectStats).map(([p, st]) => ({ p, rate: st.total ? st.pass/st.total*100 : 0, ...st })).sort((a,b) => a.rate - b.rate);

    // 班级对比
    const classCompare = classes.map(cls => {
        const ids = new Set(state.students.filter(s => _classOf(s) === cls).map(s => s.id));
        let t = 0, p = 0;
        for (let sc of state.scores) {
            if (!ids.has(sc.student_id) || sc.project === '身高' || sc.project === '体重') continue;
            const student = state.students.find(s => s.id === sc.student_id);
            if (!student) continue;
            const r = getScore(student.grade, student.gender, sc.project, sc.value);
            if (r) { t++; if (r.level !== '不及格') p++; }
        }
        return { cls, rate: t ? p/t*100 : 0, total: t };
    }).filter(c => c.total > 0).sort((a,b) => b.rate - a.rate);

    // 班级薄弱项 TOP3 → 班级训练建议
    const weakTop = projSorted.slice(0, 3).filter(x => x.rate < 100);

    // 个人建议列表
    const stuList = stu.map(s => {
        const a = analyzeStudent(s);
        const weak = a.results.filter(r => r.level === '不及格').map(r => r.project);
        return { s, a, weak };
    }).filter(x => x.a.results.length > 0 || x.a.bmi);

    document.getElementById('app').innerHTML = renderNav('analysis') + `
    <div class="container">
        <div class="card"><div class="flex-between" style="flex-wrap:wrap;gap:8px;">
            <div class="h2" style="margin:0;">📊 成绩分析</div>
            ${classes.length > 1 ? `<select class="input" style="padding:6px 10px;font-size:13px;width:auto;" onchange="window._analysisClass=this.value;renderAnalysis();">
                <option value="全部" ${window._analysisClass==='全部'?'selected':''}>全部班级</option>
                ${classes.map(c => `<option value="${c}" ${c===window._analysisClass?'selected':''}>${c}</option>`).join('')}
            </select>` : ''}
        </div>
        <div class="stat-grid" style="margin-top:12px;">
            <div class="stat-card"><div class="stat-value">${stu.length}</div><div class="stat-label">学生总数</div></div>
            <div class="stat-card"><div class="stat-value">${stuList.length}</div><div class="stat-label">已有成绩</div></div>
            <div class="stat-card"><div class="stat-value">${passRate.toFixed(1)}%</div><div class="stat-label">达标率</div></div>
            <div class="stat-card"><div class="stat-value">${excRate.toFixed(1)}%</div><div class="stat-label">优秀率</div></div>
        </div></div>

        <div class="card" style="border-color:#bfdbfe;">
            <div class="flex-between" style="flex-wrap:wrap;gap:8px;">
                <div class="h2" style="margin:0;">🎯 优良率看板</div>
                <div style="font-size:12px;color:#64748b;">按国家学生体质健康标准总分（不含加分）</div>
            </div>
            <div style="display:flex;align-items:flex-end;gap:10px;margin-top:12px;flex-wrap:wrap;">
                <div style="font-size:38px;font-weight:800;color:${goodRateColor};line-height:1;">${judged.length ? goodRate.toFixed(1) : '--'}%</div>
                <div style="font-size:13px;color:#64748b;padding-bottom:4px;">当前优良率（优秀+良好）</div>
            </div>
            <div style="font-size:13px;color:#475569;margin-top:8px;">
                已算总分 <b>${judged.length}</b> 人 · 其中优良 <b>${goodCount}</b> 人 · 缺项未计入 <b>${missingCount}</b> 人
            </div>
            <div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:#eff6ff;border:1px solid #bfdbfe;font-size:12px;color:#1e40af;line-height:1.8;">
                <b>国家要求</b>：到 2027 年，初中阶段学生体质健康优良率不低于 <b>60%</b>；小学不低于 65%，高中不低于 50%。依据《国家学生体质健康标准(2014 年修订)》。
            </div>
            <div style="display:flex;align-items:center;gap:8px;margin-top:12px;flex-wrap:wrap;">
                <span style="font-size:13px;color:#1e40af;font-weight:600;">目标优良率</span>
                <input id="good-rate-target" class="input" type="number" min="1" max="100" step="1" value="${targetGood}" style="width:90px;padding:6px 10px;font-size:15px;text-align:center;">
                <span style="font-size:13px;color:#64748b;">%</span>
                <button class="btn btn-primary" style="padding:8px 14px;font-size:13px;" onclick="setTargetGoodRate(document.getElementById('good-rate-target').value)">计算差距</button>
                <button class="btn" style="padding:8px 14px;font-size:13px;background:#e0e7ff;color:#3730a3;" onclick="setTargetGoodRate(${_nationGoodTarget()})">按国家标准 ${_nationGoodTarget()}%</button>
                <button class="btn" style="padding:8px 14px;font-size:13px;background:#f59e0b;color:white;" onclick="openBulkFixModal()">📝 批量补录真实成绩</button>
            </div>
            <div style="margin-top:12px;padding:10px 12px;border-radius:8px;background:${goodGap > 0 ? '#fef2f2' : '#f0fdf4'};color:${goodGap > 0 ? '#b91c1c' : '#15803d'};font-size:14px;font-weight:600;">
                ${judged.length === 0 ? '还没有学生把所有项目录完，暂时算不出优良率。' : (goodGap > 0 ? `距离 ${targetGood}% 还差 ${goodGap} 人达到良好（总分 80 分以上）` : `已达标：当前 ${goodRate.toFixed(1)}% ≥ 目标 ${targetGood}%`)}
            </div>
            ${(goodGap > 0 && judged.length > 0) ? `<div style="font-size:12px;color:#64748b;margin-top:6px;">低于良好的学生共 ${belowGood.length} 人${goodGap > belowGood.length ? `，就算全部提到 80 分，最高也只能到 ${maxRate.toFixed(1)}%` : ''}</div>` : ''}
            ${candidates.length > 0 ? `
            <div style="margin-top:14px;font-size:13px;font-weight:700;color:#1e293b;">📋 临界学生名单（离良好线最近，优先补测/训练）</div>
            ${candidates.map(x => {
                const weakest = x.wt.items.filter(it => it.project !== 'BMI').sort((a, b) => a.score - b.score)[0];
                const suggestion = weakest ? _suggestionHtml(x, weakest.project) : '';
                const fixed = editCounts[x.s.id] || 0;
                return `<div style="padding:8px 10px;margin-top:6px;background:#f8fafc;border-radius:8px;font-size:13px;">
                    <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                        <span><b>${x.s.name}</b> <span style="color:#64748b;">${_classOf(x.s)}</span>${fixed ? ` <span style="font-size:10px;background:#fef3c7;color:#92400e;border-radius:6px;padding:1px 6px;">已修正 ${fixed} 次</span>` : ''}</span>
                        <span style="color:#64748b;">总分 <b style="color:#1e293b;">${x.wt.total.toFixed(1)}</b> · 离 80 差 <b style="color:#dc2626;">${(80 - x.wt.total).toFixed(1)}</b> 分${weakest ? ` · 最拉分：${_displayProject(weakest.project)} ${weakest.score} 分` : ''}</span>
                    </div>
                    ${suggestion ? `<div style="font-size:12px;color:#1d4ed8;margin-top:3px;">${suggestion}</div>` : ''}
                </div>`;
            }).join('')}
            ${belowGood.length > candidates.length ? `<div style="font-size:12px;color:#64748b;margin-top:6px;">只显示前 ${candidates.length} 人，共 ${belowGood.length} 人低于良好。</div>` : ''}
            ` : ''}
            ${editLog.length ? `<div style="margin-top:14px;padding-top:12px;border-top:1px dashed #e2e8f0;">
                <div style="font-size:13px;font-weight:700;color:#1e293b;">🗂 修正记录（最近 ${Math.min(editLog.length, 5)} 批）</div>
                ${editLog.slice(0, 5).map(b => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;margin-top:6px;background:#f8fafc;border-radius:8px;font-size:12px;">
                    <span style="color:#475569;">${new Date(b.time).toLocaleString('zh-CN')} · ${b.items.length} 条</span>
                    <button class="btn btn-sm" style="padding:4px 10px;font-size:12px;background:#fee2e2;color:#b91c1c;" onclick="undoScoreEditBatch('${b.id}')">撤销</button>
                </div>`).join('')}
            </div>` : ''}
            <div style="font-size:12px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:8px 10px;margin-top:12px;">
                说明：点“批量补录真实成绩”填写补测后的真实数值，不要填没有测过的分数。每次补录都会记录原值、新值和时间，可一键撤销。
            </div>
        </div>

        ${total > 0 ? `
        <div class="card"><div class="h2">🎯 等级分布</div>
            ${[['优秀','var(--success,#16a34a)','badge-excellent'],['良好','#3b82f6','badge-good'],['及格','#f59e0b','badge-pass'],['不及格','#ef4444','badge-fail']].map(([lv, color]) => {
                const n = levels[lv]||0; const pct = total ? (n/total*100) : 0;
                return `<div style="margin:10px 0;"><div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px;"><span>${lv}</span><span style="color:#64748b;">${n} 人 · ${pct.toFixed(1)}%</span></div>
                <div style="background:#f1f5f9;height:14px;border-radius:7px;overflow:hidden;"><div style="width:${pct}%;height:100%;background:${color};border-radius:7px;transition:width .4s;"></div></div></div>`;
            }).join('')}
        </div>

        <div class="card"><div class="h2">📈 各项目达标率（弱项排前）</div>
            ${projSorted.map(x => { const color = x.rate >= 80 ? '#16a34a' : x.rate >= 60 ? '#f59e0b' : '#ef4444';
                return `<div style="margin:10px 0;"><div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px;"><span>${_displayProject(x.p)}</span><span style="color:#64748b;">${x.rate.toFixed(0)}% 达标 (${x.total}人测)</span></div>
                <div style="background:#f1f5f9;height:14px;border-radius:7px;overflow:hidden;"><div style="width:${x.rate}%;height:100%;background:${color};border-radius:7px;transition:width .4s;"></div></div></div>`; }).join('')}
        </div>

        ${classCompare.length > 1 ? `<div class="card"><div class="h2">🏫 班级达标率对比</div>
            ${classCompare.map(c => { const color = c.rate >= 80 ? '#16a34a' : c.rate >= 60 ? '#f59e0b' : '#ef4444';
                return `<div style="margin:10px 0;"><div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px;"><span>${c.cls}</span><span style="color:#64748b;">${c.rate.toFixed(1)}%</span></div>
                <div style="background:#f1f5f9;height:14px;border-radius:7px;overflow:hidden;"><div style="width:${c.rate}%;height:100%;background:${color};border-radius:7px;"></div></div></div>`; }).join('')}
        </div>` : ''}

        <div class="card" style="background:#fffbeb;border-color:#fde68a;">
            <div class="h2">💪 班级训练建议 <span class="text-muted" style="font-size:12px;">依据 NSCA 青少年抗阻训练指南 / ACSM 运动处方原则</span></div>
            ${weakTop.length === 0 ? '<div class="text-muted">暂无薄弱项，班级整体达标良好，保持现有训练节奏！</div>' : weakTop.map((x, i) => {
                const adv = TRAINING_ADVICE[x.p];
                if (!adv) return '';
                const plan = adv.fail || adv;
                return `<div style="margin:14px 0;padding:12px;background:white;border-radius:10px;border:1px solid #fde68a;">
                    <div style="font-weight:700;margin-bottom:4px;">${i+1}. ${_displayProject(x.p)}（达标率 ${x.rate.toFixed(0)}%，练：${adv.name}）</div>
                    ${plan.methods.map(m => `<div style="font-size:13px;color:#475569;margin:4px 0 0 12px;">• ${m}</div>`).join('')}
                    <div style="font-size:12px;color:#16a34a;margin-top:6px;margin-left:12px;">⏰ ${plan.freq}</div>
                    ${adv.safety ? `<div style="font-size:12px;color:#dc2626;margin-top:4px;margin-left:12px;">⚠️ ${adv.safety}</div>` : ''}
                </div>`;
            }).join('')}
            ${(() => {
                const cw = window.TCB_ADVICE && window.TCB_ADVICE.classWeekly;
                if (!cw) return '';
                if (typeof cw === 'string') return `<div style="font-size:12px;color:#92400e;margin-top:10px;">${cw}</div>`;
                return `<div style="margin-top:12px;padding-top:10px;border-top:1px dashed #fde68a;">
                    <div style="font-weight:700;font-size:13px;color:#92400e;margin-bottom:4px;">📅 班级每周训练模板${cw.title ? '（' + cw.title + '）' : ''}</div>
                    ${(cw.sessions || cw.days || []).map(s => {
                        if (typeof s[1] === 'string') return `<div style="font-size:13px;color:#78350f;margin:4px 0 0 12px;"><b>${s[0]}</b> ${s[1]}</div>`;
                        return `<div style="margin:8px 0 0 12px;">
                            <div style="font-size:13px;font-weight:700;color:#78350f;">${s[0]}</div>
                            ${s[1].map(line => `<div style="font-size:13px;color:#78350f;margin:2px 0 0 10px;">• ${line}</div>`).join('')}
                        </div>`;
                    }).join('')}
                    ${cw.daily ? `<div style="font-size:13px;color:#78350f;margin:6px 0 0 12px;">📌 每天：${cw.daily}</div>` : ''}
                    ${cw.examWeek ? `<div style="font-size:13px;color:#78350f;margin:3px 0 0 12px;">🏁 ${cw.examWeek}</div>` : ''}
                    ${cw.tip ? `<div style="font-size:13px;color:#78350f;margin:3px 0 0 12px;">💡 ${cw.tip}</div>` : ''}
                </div>`;
            })()}
        </div>` : '<div class="card"><div class="empty">还没有成绩数据，先去录入成绩吧</div></div>'}

        <div class="card"><div class="h2">👤 个人诊断报告 <span class="text-muted" style="font-size:12px;">点学生展开训练 + 饮食建议</span></div>
            ${stuList.length === 0 ? '<div class="empty">暂无成绩数据</div>' : stuList.map(({ s, a, weak }) => {
                const dietKey = a.bmi ? (a.bmi.level || '正常') : '正常';
                const diet = DIET_ADVICE[dietKey] || DIET_ADVICE['正常'];
                const weakProjects = [...new Set(weak)];
                return `<div style="border:1px solid var(--border);border-radius:10px;margin:8px 0;overflow:hidden;">
                    <div onclick="toggleStuDetail('${s.id}')" style="display:flex;align-items:center;gap:10px;padding:12px;cursor:pointer;background:#f8fafc;">
                        <span style="font-weight:600;">${s.name}</span>
                        <span style="font-size:12px;color:#64748b;">${s.gender||''} · ${s.grade||''}${s.class_name||''}</span>
                        ${a.bmi ? `<span class="badge ${a.bmi.level==='正常'?'badge-good':a.bmi.level==='低体重'?'badge-pass':a.bmi.level==='超重'?'badge-warning':'badge-fail'}">BMI ${a.bmi.value} ${a.bmi.level}</span>` : ''}
                        ${weakProjects.length === 0 ? '<span class="badge badge-excellent" style="margin-left:auto;">全达标</span>' : `<span class="badge badge-fail" style="margin-left:auto;">薄弱 ${weakProjects.length} 项</span>`}
                    </div>
                    <div id="detail-${s.id}" style="display:none;padding:12px;border-top:1px solid var(--border);">
                        <div style="font-size:13px;font-weight:600;margin-bottom:6px;">📋 各项目成绩</div>
                        ${a.results.map(r => { const badge = r.level==='优秀'?'badge-excellent':r.level==='良好'?'badge-good':r.level==='及格'?'badge-pass':'badge-fail';
                            return `<span class="badge ${badge}" style="margin:2px;">${r.project} ${r.level}</span>`; }).join('') || '<div class="text-muted" style="font-size:13px;">暂无测试成绩</div>'}
                        ${(a.results.some(r => r.level === '不及格' || r.level === '及格')) ? `<div style="font-size:13px;font-weight:600;margin:12px 0 6px;">🏃 针对性训练建议</div>
                            ${a.results.filter(r => r.level === '不及格' || r.level === '及格').map(r => {
                                const adv = TRAINING_ADVICE[r.project]; if (!adv) return '';
                                const isFail = r.level === '不及格';
                                const plan = isFail ? (adv.fail || adv) : (adv.improve || adv);
                                const fmtVal = (r.project==='耐力跑'||r.project==='50米×8往返跑') ? fmtEndurance(r.value) : r.value;
                                // 算离及格线差多少（从评分表找及格那一行的数值）
                                let gapInfo = '';
                                try {
                                    const tbl = resolveScoringTable(s.gender==='女' ? 
                                        ({'耐力跑':'表1-16','50米×8往返跑':'表1-16','50米跑':'表1-6','立定跳远':'表1-12','坐位体前屈':'表1-8','肺活量':'表1-4','一分钟跳绳':'表1-10','一分钟仰卧起坐':'表1-14','仰卧起坐引体':'表1-14'})[r.project] || '表1-1' :
                                        ({'耐力跑':'表1-15','50米×8往返跑':'表1-15','50米跑':'表1-5','立定跳远':'表1-11','坐位体前屈':'表1-7','肺活量':'表1-3','一分钟跳绳':'表1-9','一分钟仰卧起坐':'表1-13','仰卧起坐引体':'表1-13'})[r.project] || '表1-1');
                                    if (tbl) {
                                        const passRow = tbl.find(row => row['等级'] === '及格');
                                        if (passRow) {
                                            const passVal = parseScoreCell(passRow[s.grade||'九年级']);
                                            if (!isNaN(passVal)) {
                                                const smaller = ['50米跑','50米×8往返跑','耐力跑'].includes(r.project);
                                                const diff = smaller ? (r.value - passVal) : (passVal - r.value);
                                                const fmtPass = (r.project==='耐力跑'||r.project==='50米×8往返跑') ? fmtEndurance(passVal) : passVal;
                                                if (isFail) gapInfo = `，距及格线 ${fmtPass} 还差 ${fmtEndurance(Math.max(0,diff))}${smaller?'':'左右'}`;
                                                else gapInfo = `，距优秀线还有提升空间`;
                                            }
                                        }
                                    }
                                } catch(e) {}
                                return `<div style="margin:8px 0;padding:10px;${isFail ? 'background:#fef2f2;' : 'background:#eff6ff;'}border-radius:8px;">
                                    <div style="font-weight:600;font-size:13px;">${isFail ? '🚨 补救' : '📈 提升'}：${r.project}（当前 ${fmtVal}，${r.level}${gapInfo}）</div>
                                    ${plan.methods.map(m => `<div style="font-size:12px;color:#475569;margin:3px 0 0 10px;">• ${m}</div>`).join('')}
                                    <div style="font-size:12px;color:${isFail ? '#dc2626' : '#2563eb'};margin-top:4px;margin-left:10px;">⏰ ${plan.freq}</div>
                                    ${isFail && adv.safety ? `<div style="font-size:12px;color:#dc2626;margin-top:3px;margin-left:10px;">⚠️ ${adv.safety}</div>` : ''}
                                </div>`; }).join('')}` : '<div style="font-size:13px;color:#16a34a;margin-top:10px;">✅ 全部项目良好及以上，保持当前运动习惯，每周 3 次以上中高强度运动维持体能！</div>'}
                        <div style="font-size:13px;font-weight:600;margin:12px 0 6px;">${diet.title}</div>
                        ${diet.items.map(it => `<div style="font-size:12px;color:#475569;margin:4px 0 0 10px;">• ${it}</div>`).join('')}
                    </div>
                </div>`;
            }).join('')}
        </div>
    </div>`;
}
function toggleStuDetail(id) {
    const el = document.getElementById(`detail-${id}`);
    if (el) el.style.display = el.style.display === 'none' ? 'block' : 'none';
}

// ============================================
// 导出（21列国网体测网格式）
// ============================================
function renderExport() {
    // 按原始上传顺序，不排序
    const sorted = [...state.students];
    document.getElementById('app').innerHTML = renderNav('export') + `
    <div class="container">
        <div class="card" style="background:linear-gradient(135deg,#16a34a,#15803d);color:white;text-align:center;">
            <div style="font-size:20px;font-weight:700;margin-bottom:6px;">📤 导出体测成绩</div>
            <div style="font-size:13px;opacity:0.9;margin-bottom:14px;">${state.students.length} 名学生 · 21 列标准格式</div>
            <div style="display:flex;flex-direction:column;gap:12px;">
                <button class="btn btn-lg" style="width:100%;background:#2563eb;color:white;font-size:15px;padding:14px;border-radius:10px;border:none;box-shadow:0 2px 8px rgba(0,0,0,0.15);" onclick="doExport()">📊 常规格式 Excel<br><span style="font-size:12px;opacity:0.9;font-weight:normal;">适合自用存档（班级编号简短）</span></button>
                <button class="btn btn-lg" style="width:100%;background:#f59e0b;color:white;font-size:15px;padding:14px;border-radius:10px;border:none;box-shadow:0 2px 8px rgba(0,0,0,0.15);font-weight:700;" onclick="doExportNational()">🏛️ 国网体测网专用格式<br><span style="font-size:12px;opacity:0.9;font-weight:normal;">班级编号按"入学年份+年级+班级"，可直接上传</span></button>
            </div>
        </div>
        <div class="card" style="background:#fef2f2;border-color:#fecaca;">
            <div class="flex-between" style="flex-wrap:wrap;gap:10px;">
                <div>
                    <div class="h2" style="margin:0;font-size:15px;">🚫 请假名单（${state.absences.length} 条记录）</div>
                    <div class="text-muted" style="font-size:12px;margin-top:4px;">各计时/录入页面点"🚫 请假"按钮记录，导出后单独存档</div>
                </div>
                <button class="btn btn-sm btn-primary" onclick="exportAbsences()">📥 下载全部请假名单</button>
            </div>
        </div>
        <div class="card"><div class="h2" style="font-size:14px;">📋 导出预览（前 5 行）</div><div style="overflow-x:auto;font-size:11px;max-height:300px;"><table style="width:100%;border-collapse:collapse;"><tr style="background:#f1f5f9;position:sticky;top:0;">${EXPORT_COLUMNS.map(c => `<th style="padding:4px;border:1px solid #e2e8f0;text-align:left;white-space:nowrap;">${c}</th>`).join('')}</tr>${sorted.slice(0,5).map(s => { const gm = GRADE_MAP[s.grade] || { code: 0 }; const cn = (s.class_name||'').match(/\d+/)?.[0] || '1'; const rowVals = { '年级编号':gm.code,'班级编号':`${gm.code}${String(cn).padStart(2,'0')}`,'班级名称':`${s.grade||''}${s.class_name||''}`,'学籍号':s.student_id||'','民族代码':s.ethnicity||'','姓名':s.name||'','性别':s.gender||'','出生日期':'','家庭住址':'','身高':_exportVal(s,'身高'),'体重':_exportVal(s,'体重'),'肺活量':_exportVal(s,'肺活量'),'50米跑':_exportVal(s,'50米跑'),'坐位体前屈':_exportVal(s,'坐位体前屈'),'一分钟跳绳':_exportVal(s,'一分钟跳绳'),'一分钟仰卧起坐':_exportVal(s,'一分钟仰卧起坐'),'50米×8往返跑':_exportVal(s,'50米×8往返跑'),'立定跳远':_exportVal(s,'立定跳远'),'800米跑':_exportVal(s,'800米跑'),'1000米跑':_exportVal(s,'1000米跑'),'引体向上':_exportVal(s,'引体向上')}; return `<tr>${EXPORT_COLUMNS.map(c => { const v = rowVals[c] || ''; const color = v === '请假' ? '#dc2626' : ''; return `<td style="padding:2px 4px;border:1px solid #e2e8f0;${color ? 'color:'+color+';font-weight:600;' : ''}">${v}</td>`; }).join('')}</tr>`; }).join('')}</table></div></div>
    </div>`;
}
function formatEndurance(value) { const seconds = parseFloat(value); if (isNaN(seconds)) return ''; const total = Math.round(seconds * 100); const mm = Math.floor(total / 6000), ss = Math.floor((total % 6000) / 100), cc = total % 100; return `${mm}'${String(ss).padStart(2,'0')}"${String(cc).padStart(2,'0')}`; }

// 统一取值：有成绩返回成绩，无成绩但请假返回"请假"，都没有返回空
// nationalFormat=true 时，50米×8往返跑也格式化成 分'秒"，班级编号按国网格式
function _exportVal(student, exportCol, nationalFormat) {
    // 先查成绩
    let scoreKey = exportCol;
    let val = '';
    if (exportCol === '800米跑') {
        if (student.gender !== '女') return '';
        scoreKey = '耐力跑';
        const f = state.scores.find(x => x.student_id === student.id && x.project === scoreKey);
        if (f) return formatEndurance(f.value);
    } else if (exportCol === '1000米跑') {
        if (student.gender !== '男') return '';
        scoreKey = '耐力跑';
        const f = state.scores.find(x => x.student_id === student.id && x.project === scoreKey);
        if (f) return formatEndurance(f.value);
    } else if (exportCol === '50米×8往返跑') {
        const f = state.scores.find(x => x.student_id === student.id && x.project === scoreKey);
        if (f) return formatEndurance(f.value);
    } else if (exportCol === '引体向上') {
        scoreKey = '仰卧起坐引体';
        const f = state.scores.find(x => x.student_id === student.id && x.project === scoreKey);
        if (f) return f.value ?? '';
    } else {
        const f = state.scores.find(x => x.student_id === student.id && x.project === scoreKey);
        if (f) return f.value ?? '';
    }
    // 成绩没有 → 查请假
    const absenceKeys = [scoreKey];
    if (exportCol === '身高' || exportCol === '体重') absenceKeys.push('身高体重');
    for (const k of absenceKeys) {
        if (state.absences.find(a => a.student_id === student.id && a.project === k)) return '请假';
    }
    return '';
}

// 国网格式班级编号：从班级名称提取入学年份 + 年级代码个位 + 班级号
// 例："小学2025级1班" → "2025101"，"初中2023级4班" → "2023304"
function _nationalClassNo(student) {
    const gm = GRADE_MAP[student.grade] || { code: 0 };
    const gradeDigit = String(gm.code).slice(-1); // 年级代码个位（11→1, 21→1, 23→3）
    // 从班级名称提取入学年份
    let enrollYear = '';
    const m1 = (student.class_name || '').match(/(\d{4})级/);
    if (m1) { enrollYear = m1[1]; }
    else {
        // 没"级"字，试试找4位年份
        const m2 = (student.class_name || '').match(/(\d{4})/);
        if (m2) { enrollYear = m2[1]; }
        else {
            // 都没有，用当前年份推算：一年级11→当年入学，二年级12→去年入学...
            const thisYear = new Date().getFullYear();
            const gradeIdx = ['一年级','二年级','三年级','四年级','五年级','六年级','七年级','八年级','九年级'].indexOf(student.grade);
            enrollYear = String(thisYear - gradeIdx);
        }
    }
    // 班级号（从 class_name 提取最后一个数字）
    const classNo = (student.class_name || '').match(/(\d+)(?:班)?$/)?.[1] || '1';
    return enrollYear + gradeDigit + String(classNo).padStart(2, '0');
}

function doExport() {
    if (state.students.length === 0) return toast('没有学生数据', 'error');
    // 按原始上传顺序，不排序
    const sorted = [...state.students];
    const aoa = [EXPORT_COLUMNS, ...sorted.map(s => {
        const gm = GRADE_MAP[s.grade] || { code: 0 };
        const cn = (s.class_name||'').match(/\d+/)?.[0] || '1';
        const row = {
            '年级编号': gm.code,
            '班级编号': `${gm.code}${String(cn).padStart(2,'0')}`,
            '班级名称': `${s.grade||''}${s.class_name||''}`,
            '学籍号': s.student_id || '',
            '民族代码': s.ethnicity || '',
            '姓名': s.name || '',
            '性别': s.gender || '',
            '出生日期': '',
            '家庭住址': '',
            '身高': _exportVal(s, '身高'),
            '体重': _exportVal(s, '体重'),
            '肺活量': _exportVal(s, '肺活量'),
            '50米跑': _exportVal(s, '50米跑'),
            '坐位体前屈': _exportVal(s, '坐位体前屈'),
            '一分钟跳绳': _exportVal(s, '一分钟跳绳'),
            '一分钟仰卧起坐': _exportVal(s, '一分钟仰卧起坐'),
            '50米×8往返跑': _exportVal(s, '50米×8往返跑'),
            '立定跳远': _exportVal(s, '立定跳远'),
            '800米跑': _exportVal(s, '800米跑'),
            '1000米跑': _exportVal(s, '1000米跑'),
            '引体向上': _exportVal(s, '引体向上'),
        };
        return EXPORT_COLUMNS.map(c => row[c] || '');
    })];
    const ws = XLSX.utils.aoa_to_sheet(aoa); ws['!cols'] = EXPORT_COLUMNS.map(c => ({ wch: 14 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '体测成绩');
    const now = new Date();
    XLSX.writeFile(wb, `体测宝_体测成绩_${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}.xls`, { bookType: 'biff8' });
    toast('导出成功！', 'success');
}

// 国网标准格式导出（和汇总版格式对齐）
// 改3处：①50米×8往返跑格式化成 分'秒"  ②班级编号用国网格式  ③耐力跑也是 分'秒"（和现有一致）
function doExportNational() {
    if (state.students.length === 0) return toast('没有学生数据', 'error');
    // 按原始上传顺序，不排序
    const sorted = [...state.students];
    const aoa = [EXPORT_COLUMNS, ...sorted.map(s => {
        const gm = GRADE_MAP[s.grade] || { code: 0 };
        const row = {
            '年级编号': gm.code,
            '班级编号': _nationalClassNo(s),
            '班级名称': `${s.grade||''}${s.class_name||''}`,
            '学籍号': s.student_id || '',
            '民族代码': s.ethnicity || '',
            '姓名': s.name || '',
            '性别': s.gender || '',
            '出生日期': '',
            '家庭住址': '',
            '身高': _exportVal(s, '身高', true),
            '体重': _exportVal(s, '体重', true),
            '肺活量': _exportVal(s, '肺活量', true),
            '50米跑': _exportVal(s, '50米跑', true),
            '坐位体前屈': _exportVal(s, '坐位体前屈', true),
            '一分钟跳绳': _exportVal(s, '一分钟跳绳', true),
            '一分钟仰卧起坐': _exportVal(s, '一分钟仰卧起坐', true),
            '50米×8往返跑': _exportVal(s, '50米×8往返跑', true),
            '立定跳远': _exportVal(s, '立定跳远', true),
            '800米跑': _exportVal(s, '800米跑', true),
            '1000米跑': _exportVal(s, '1000米跑', true),
            '引体向上': _exportVal(s, '引体向上', true),
        };
        return EXPORT_COLUMNS.map(c => row[c] || '');
    })];
    const ws = XLSX.utils.aoa_to_sheet(aoa); ws['!cols'] = EXPORT_COLUMNS.map(c => ({ wch: 14 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '体测成绩');
    const now = new Date();
    XLSX.writeFile(wb, `体测宝_国网格式_${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}.xls`, { bookType: 'biff8' });
    toast('国网格式导出成功！', 'success');
}

// ============================================
// 管理员后台
// ============================================
// 排队点名（语音播报）
// ============================================
let rollCallTimer = null;
let rollCallIndex = 0;
let rollCallAutoPlaying = false;
let rollCallIntervalSec = 5; // 间隔秒数
function renderRollCall() {
    if (rollCallTimer) { clearInterval(rollCallTimer); rollCallTimer = null; }
    rollCallAutoPlaying = false;
    
    // 先应用班级+性别筛选
    let students = _getFilteredStudents();
    const gFilter = window._genderFilter || '全部';
    if (gFilter !== '全部') students = students.filter(s => s.gender === gFilter);
    const count = students.length;
    
    document.getElementById('app').innerHTML = renderNav('rollcall') + `
    <div class="container">
        ${_classFilterBar()}
        <div class="card" style="padding:10px 16px;margin-bottom:12px;background:#fef7ed;border-color:#fed7aa;">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <span style="font-size:13px;color:#9a3412;font-weight:600;">♂♀ 性别筛选：</span>
                <select class="input" style="padding:4px 10px;font-size:13px;width:auto;"
                    onchange="window._genderFilter=this.value;renderRollCall();">
                    <option value="全部" ${gFilter==='全部'?'selected':''}>全部（${_getFilteredStudents().length}人）</option>
                    <option value="男" ${gFilter==='男'?'selected':''}>男生（${_getFilteredStudents().filter(s=>s.gender==='男').length}人）</option>
                    <option value="女" ${gFilter==='女'?'selected':''}>女生（${_getFilteredStudents().filter(s=>s.gender==='女').length}人）</option>
                </select>
                <span style="font-size:12px;color:#64748b;">共 ${count} 人待点名</span>
            </div>
        </div>
        <div class="card">
            <div class="flex-between" style="flex-wrap:wrap;gap:10px;">
                <div>
                    <div class="h2" style="margin:0;">📢 排队点名</div>
                    <div class="text-muted" style="font-size:12px;margin-top:4px;">点击名字语音播报 · 支持自动顺序点名</div>
                </div>
                <div class="flex" style="gap:8px;align-items:center;flex-wrap:wrap;">
                    <span style="font-size:13px;color:#64748b;">间隔</span>
                    <select id="rc-interval" class="input" style="padding:4px 8px;font-size:13px;width:auto;" onchange="rollCallIntervalSec=parseInt(this.value);document.querySelectorAll('.interval-reload').forEach(fn=>fn());">
                        <option value="2" ${rollCallIntervalSec===2?'selected':''}>2秒</option>
                        <option value="3" ${rollCallIntervalSec===3?'selected':''}>3秒</option>
                        <option value="4" ${rollCallIntervalSec===4?'selected':''}>4秒</option>
                        <option value="5" ${rollCallIntervalSec===5?'selected':''}>5秒</option>
                        <option value="6" ${rollCallIntervalSec===6?'selected':''}>6秒</option>
                        <option value="8" ${rollCallIntervalSec===8?'selected':''}>8秒</option>
                        <option value="10" ${rollCallIntervalSec===10?'selected':''}>10秒</option>
                        <option value="15" ${rollCallIntervalSec===15?'selected':''}>15秒</option>
                    </select>
                    <button class="btn btn-primary btn-sm" onclick="rollCallStartAuto()">▶ 自动点名</button>
                    <button class="btn btn-danger btn-sm" onclick="rollCallStopAuto()">⏹ 停止</button>
                    <button class="btn btn-sm btn-ghost" onclick="rollCallReset()">🔄 重置</button>
                </div>
            </div>
        </div>
        
        <div class="card" id="rc-progress" style="background:#f0fdf4;border:1px solid #86efac;display:none;">
            <div style="display:flex;align-items:center;gap:10px;">
                <div style="font-size:18px;">🔊</div>
                <div style="flex:1;">
                    <div style="font-size:13px;color:#15803d;font-weight:600;">
                        正在点名 <span id="rc-now-name">--</span>
                        <span id="rc-now-idx" style="color:#94a3b8;margin-left:8px;">1/${count}</span>
                    </div>
                    <div style="background:#e2e8f0;height:6px;border-radius:3px;margin-top:6px;overflow:hidden;">
                        <div id="rc-bar" style="background:#22c55e;height:100%;width:0%;transition:width 0.3s;"></div>
                    </div>
                </div>
                <div class="flex" style="gap:6px;">
                    <button class="btn btn-sm btn-ghost" onclick="rollCallPrev()">⬅ 上一个</button>
                    <button class="btn btn-sm btn-ghost" onclick="rollCallNext()">跳过 ➡</button>
                </div>
            </div>
        </div>
        
        <div class="card">
            <div class="group-header" style="font-size:13px;color:#64748b;">点击名字手动播报，或点"自动点名"顺序播放</div>
            ${count === 0 ? '<div class="empty">暂无学生，请先导入名单</div>' : students.map((s, i) => `
                <div id="rc-row-${i}" class="rc-row" onclick="rollCallSpeakOne(${i})" style="display:flex;align-items:center;gap:12px;padding:12px;border-radius:8px;cursor:pointer;border:2px solid transparent;transition:all 0.15s;">
                    <span id="rc-check-${i}" style="font-size:20px;color:#94a3b8;">⚪</span>
                    <span style="font-size:14px;color:#64748b;width:28px;text-align:center;">#${i+1}</span>
                    <span style="flex:1;font-size:15px;font-weight:500;">${s.name}</span>
                    <span style="font-size:12px;color:#94a3b8;">${s.gender||''} ${s.grade||''}${s.class_name||''}</span>
                    <span style="font-size:20px;color:#60a5fa;">🔊</span>
                </div>
            `).join('')}
        </div>
    </div>`;
    
    // 样式
    const styleId = 'rc-inject-style';
    if (!document.getElementById(styleId)) {
        const st = document.createElement('style');
        st.id = styleId;
        st.textContent = `.rc-row:hover { background: #f1f5f9; border-color: #e2e8f0; } .rc-row.active { background: #fef3c7; border-color: #f59e0b; }`;
        document.head.appendChild(st);
    }
}
function rollCallSpeakOne(idx) {
    const students = _rollCallStudents();
    if (!students[idx]) return;
    // 高亮当前行
    document.querySelectorAll('.rc-row').forEach(el => el.classList.remove('active'));
    const row = document.getElementById(`rc-row-${idx}`);
    if (row) row.classList.add('active');
    // 播报："XXX，请出列"
    _speak(`${students[idx].name}，请出列`);
}
function rollCallMarkCheck(idx) {
    const el = document.getElementById(`rc-check-${idx}`);
    if (el) el.textContent = '✅';
}
// 点名专用：班级+性别双筛选
function _rollCallStudents() {
    let list = _getFilteredStudents();
    const gFilter = window._genderFilter || '全部';
    if (gFilter !== '全部') list = list.filter(s => s.gender === gFilter);
    return list;
}

function rollCallStartAuto() {
    if (rollCallAutoPlaying) return;
    const students = _rollCallStudents();
    if (students.length === 0) return toast('暂无学生', 'error');
    
    // 重置到下一个未完成的
    if (rollCallIndex >= students.length) rollCallIndex = 0;
    
    rollCallAutoPlaying = true;
    document.getElementById('rc-progress').style.display = 'block';
    
    // 立即播第一个
    rollCallPlayCurrent();
    
    // 定时播下一个
    const intervalMs = rollCallIntervalSec * 1000;
    rollCallTimer = setInterval(() => rollCallPlayNext(), intervalMs);
    toast(`▶ 开始自动点名，间隔 ${rollCallIntervalSec} 秒`, 'info');
}
function rollCallStopAuto() {
    rollCallAutoPlaying = false;
    if (rollCallTimer) { clearInterval(rollCallTimer); rollCallTimer = null; }
    _stopSpeak();
    document.getElementById('rc-progress').style.display = 'none';
    toast('⏹ 已停止点名', 'info');
}
function rollCallPlayCurrent() {
    const students = _rollCallStudents();
    const idx = rollCallIndex;
    if (!students[idx]) { rollCallStopAuto(); toast('✅ 全部点完', 'success'); return; }
    
    const bar = document.getElementById('rc-bar');
    if (bar) bar.style.width = `${((idx + 1) / students.length) * 100}%`;
    const nameEl = document.getElementById('rc-now-name');
    if (nameEl) nameEl.textContent = students[idx].name;
    const idxEl = document.getElementById('rc-now-idx');
    if (idxEl) idxEl.textContent = `${idx + 1}/${students.length}`;
    
    rollCallSpeakOne(idx);
}
function rollCallPlayNext() {
    rollCallMarkCheck(rollCallIndex);
    rollCallIndex++;
    rollCallPlayCurrent();
}
function rollCallNext() {
    rollCallMarkCheck(rollCallIndex);
    rollCallIndex++;
    rollCallPlayCurrent();
}
function rollCallPrev() {
    rollCallIndex = Math.max(0, rollCallIndex - 1);
    rollCallPlayCurrent();
}
function rollCallReset() {
    rollCallStopAuto();
    rollCallIndex = 0;
    document.querySelectorAll('.rc-check').forEach(el => { if (el) el.textContent = '⚪'; });
    document.querySelectorAll('.rc-row').forEach(el => el.classList.remove('active'));
}

// ============================================
// 管理员后台
// ============================================
let adminLoggedIn = false;
let adminCodesCache = [];

function renderAdmin() {
    if (!adminLoggedIn) return renderAdminLogin();
    
    document.getElementById('app').innerHTML = renderNav('admin') + `
    <div class="container">
        <div class="card" style="background:linear-gradient(135deg,#dc2626,#991b1b);color:white;text-align:center;">
            <div style="font-size:20px;font-weight:700;margin-bottom:6px;">🔐 管理员后台</div>
            <div style="font-size:12px;opacity:0.8;">激活码生成 · 查询 · 禁用</div>
            <button class="btn" style="margin-top:10px;background:rgba(255,255,255,0.2);color:white;" onclick="adminLogout()">退出登录</button>
        </div>

        <div class="card">
            <div class="h2" style="font-size:14px;margin-bottom:12px;">➕ 生成激活码</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                <label style="font-size:13px;">类型：
                    <select id="admin-plan" class="input" style="width:auto;" onchange="document.getElementById('admin-days').disabled=this.value==='PERMANENT'">
                        <option value="PERMANENT">永久会员</option>
                        <option value="TRIAL">限时体验码</option>
                    </select>
                </label>
                <label style="font-size:13px;">天数：
                    <input id="admin-days" class="input" style="width:80px;" type="number" min="1" max="365" value="1">
                </label>
                <label style="font-size:13px;">数量：
                    <input id="admin-count" class="input" style="width:80px;" type="number" min="1" max="50" value="5">
                </label>
                <button class="btn btn-primary" onclick="adminGenerate()">🔑 批量生成</button>
            </div>
            <div id="admin-gen-result" style="margin-top:12px;"></div>
        </div>

        <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
                <div class="h2" style="font-size:14px;">📋 激活码列表</div>
                <button class="btn" onclick="adminRefreshList()">🔄 刷新</button>
            </div>
            <div id="admin-codes-list">
                <div style="text-align:center;color:#888;padding:20px;">加载中...</div>
            </div>
        </div>

        <div class="card">
            <div class="h2" style="font-size:14px;margin-bottom:12px;">📢 修改公告</div>
            <textarea id="admin-announcement" style="width:100%;min-height:100px;border:1px solid #ddd;border-radius:8px;padding:10px;font-size:13px;resize:vertical;">${LS.get('tb_announcement', '') || ''}</textarea>
            <div style="font-size:11px;color:#888;margin-top:4px;">留空则恢复默认公告。支持纯文本，自动换行。</div>
            <button class="btn btn-primary" style="margin-top:8px;" onclick="saveAnnouncement()">💾 保存公告</button>
            <div id="announcement-preview" style="margin-top:10px;"></div>
        </div>

        <div class="card">
            <div class="h2" style="font-size:14px;margin-bottom:12px;">🔑 修改管理员密码</div>
            <div class="form-group" style="margin-bottom:8px;">
                <label class="label">当前密码</label>
                <input id="admin-old-pwd" class="input" type="password" placeholder="当前密码">
            </div>
            <div class="form-group" style="margin-bottom:8px;">
                <label class="label">新密码（至少 4 位）</label>
                <input id="admin-new-pwd" class="input" type="password" placeholder="新密码">
            </div>
            <div class="form-group" style="margin-bottom:12px;">
                <label class="label">确认新密码</label>
                <input id="admin-new-pwd2" class="input" type="password" placeholder="再输一次">
            </div>
            <button class="btn btn-primary btn-block" onclick="changeAdminPwd()">✅ 修改密码</button>
        </div>
    </div>`;
    adminRefreshList();
}

function renderAdminLogin() {
    document.getElementById('app').innerHTML = renderNav('admin') + `
    <div class="container">
        <div class="card" style="max-width:400px;margin:40px auto;text-align:center;">
            <div style="font-size:24px;margin-bottom:12px;">🔐</div>
            <div class="h2">管理员登录</div>
            <div style="font-size:12px;color:#888;margin-bottom:16px;">只有管理员才能进入此页面</div>
            <input id="admin-pwd" class="input" type="password" placeholder="管理员密码" style="margin-bottom:12px;" onkeydown="if(event.key==='Enter')adminLogin()">
            <button class="btn btn-primary btn-block" onclick="adminLogin()">登录</button>
        </div>
    </div>`;
}

async function adminLogin() {
    const pwd = document.getElementById('admin-pwd').value.trim();
    if (!pwd) return toast('请输入密码', 'error');
    if (!SB.ready()) return toast('云端未连接', 'error');
    
    const r = await SB.adminList(pwd);
    if (r.ok) {
        adminLoggedIn = true;
        localStorage.setItem('tb_admin_pwd', pwd); // 临时存一下
        toast('登录成功', 'success');
        renderAdmin();
    } else {
        toast(r.message || '密码错误', 'error');
    }
}

// 公告管理
function saveAnnouncement() {
    const text = document.getElementById('admin-announcement').value.trim();
    LS.set('tb_announcement', text);
    toast(text ? '✅ 公告已保存' : '✅ 已恢复默认公告', 'success');
    // 预览
    document.getElementById('announcement-preview').innerHTML = 
        '<div style="font-size:11px;color:#888;margin-bottom:4px;">预览：</div>' + 
        renderAnnouncement();
}

function adminLogout() {
    adminLoggedIn = false;
    localStorage.removeItem('tb_admin_pwd');
    renderAdmin();
}

async function changeAdminPwd() {
    const oldPwd = document.getElementById('admin-old-pwd').value.trim();
    const newPwd = document.getElementById('admin-new-pwd').value.trim();
    const newPwd2 = document.getElementById('admin-new-pwd2').value.trim();
    
    if (!oldPwd) return toast('请输入当前密码', 'error');
    if (newPwd.length < 4) return toast('新密码至少 4 位', 'error');
    if (newPwd !== newPwd2) return toast('两次新密码不一致', 'error');
    if (newPwd === oldPwd) return toast('新密码不能和旧密码相同', 'error');
    
    toast('⏳ 修改中...', 'info');
    try {
        const { data, error } = await supabase.rpc('admin_update_password', {
            old_pwd: oldPwd,
            new_pwd: newPwd
        });
        if (error) throw error;
        
        localStorage.setItem('tb_admin_pwd', newPwd);
        document.getElementById('admin-old-pwd').value = '';
        document.getElementById('admin-new-pwd').value = '';
        document.getElementById('admin-new-pwd2').value = '';
        toast('✅ 密码修改成功！', 'success');
    } catch (e) {
        toast('修改失败：' + (e.message || '原密码可能不对'), 'error');
    }
}

async function adminGenerate() {
    const pwd = localStorage.getItem('tb_admin_pwd');
    const plan = document.getElementById('admin-plan').value;
    const count = parseInt(document.getElementById('admin-count').value) || 5;
    const days = plan === 'PERMANENT' ? 99999 : (parseInt(document.getElementById('admin-days').value) || 1);
    
    const r = await SB.adminGenerate(pwd, plan, days, count);
    const box = document.getElementById('admin-gen-result');
    
    if (r.ok) {
        box.innerHTML = `<div style="background:#f0fdf4;border:1px solid #86efac;border-radius:8px;padding:12px;">
            <div style="color:#166534;font-weight:600;margin-bottom:8px;">✅ 生成成功 ${r.codes.length} 个激活码</div>
            <div style="font-family:monospace;font-size:12px;line-height:1.8;">
                ${r.codes.map(c => `<div>${c.new_code} — ${c.plan_type === 'PERMANENT' ? '永久' : c.days + '天'}</div>`).join('')}
            </div>
            <button class="btn" style="margin-top:8px;" onclick="navigator.clipboard.writeText(\`${r.codes.map(c => c.new_code).join('\\n')}\`).then(()=>toast('已复制到剪贴板','success'))">📋 复制全部</button>
        </div>`;
        adminRefreshList();
    } else {
        box.innerHTML = `<div style="background:#fef2f2;border:1px solid #fca5a5;border-radius:8px;padding:12px;color:#991b1b;">❌ ${r.message}</div>`;
    }
}

async function adminRefreshList() {
    const pwd = localStorage.getItem('tb_admin_pwd');
    const r = await SB.adminList(pwd);
    const box = document.getElementById('admin-codes-list');
    if (!box) return;
    
    if (r.ok) {
        adminCodesCache = r.codes;
        if (r.codes.length === 0) {
            box.innerHTML = '<div style="text-align:center;color:#888;padding:20px;">暂无激活码</div>';
            return;
        }
        box.innerHTML = `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:12px;">
            <tr style="background:#f1f5f9;">
                <th style="padding:6px;border:1px solid #e2e8f0;text-align:left;">激活码</th>
                <th style="padding:6px;border:1px solid #e2e8f0;">类型</th>
                <th style="padding:6px;border:1px solid #e2e8f0;">有效期</th>
                <th style="padding:6px;border:1px solid #e2e8f0;">状态</th>
                <th style="padding:6px;border:1px solid #e2e8f0;">操作</th>
            </tr>
            ${r.codes.map(c => `<tr>
                <td style="padding:4px 6px;border:1px solid #e2e8f0;font-family:monospace;">${c.code}</td>
                <td style="padding:4px 6px;border:1px solid #e2e8f0;text-align:center;">${c.plan_type === 'PERMANENT' ? '永久' : '试用'}</td>
                <td style="padding:4px 6px;border:1px solid #e2e8f0;text-align:center;">${c.days >= 99999 ? '永久' : c.days + '天'}</td>
                <td style="padding:4px 6px;border:1px solid #e2e8f0;text-align:center;">${c.is_used ? '<span style="color:#dc2626;">❌ 已用</span>' : '<span style="color:#16a34a;">✅ 可用</span>'}</td>
                <td style="padding:4px 6px;border:1px solid #e2e8f0;text-align:center;">${c.is_used ? '-' : `<button class="btn" style="padding:2px 8px;font-size:11px;" onclick="adminDisable('${c.code}')">禁用</button>`}</td>
            </tr>`).join('')}
        </table></div>`;
    } else {
        box.innerHTML = `<div style="color:#991b1b;padding:20px;text-align:center;">❌ ${r.message}</div>`;
    }
}

async function adminDisable(code) {
    if (!confirm(`确定禁用激活码 ${code} 吗？`)) return;
    const pwd = localStorage.getItem('tb_admin_pwd');
    const r = await SB.adminDisable(pwd, code);
    if (r.ok && r.success) {
        toast('已禁用', 'success');
        adminRefreshList();
    } else {
        toast('禁用失败', 'error');
    }
}

// ============================================
// Magic Link / 重置密码 回跳处理
// ============================================
async function handleMagicLinkInUrl() {
    try {
        if (!window.supabase) return;
        const hash = window.location.hash;
        
        // 解析 hash 参数
        const params = new URLSearchParams(hash.substring(1));
        const accessToken = params.get('access_token');
        const refreshToken = params.get('refresh_token');
        const type = params.get('type');
        const error = params.get('error');
        const errorDesc = params.get('error_description');
        
        if (error) {
            toast('❌ 链接无效: ' + (errorDesc || error), 'error');
            window.location.hash = '';
            return;
        }
        if (!accessToken) return;
        
        // 设置 session
        const { data, error: setErr } = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken
        });
        if (setErr) {
            toast('❌ 验证失败: ' + setErr.message, 'error');
            return;
        }
        
        const user = data?.user;
        if (!user) {
            toast('❌ 未找到用户', 'error');
            return;
        }
        
        console.log('[体测宝] Magic Link 成功 type=' + type, user.email);
        
        // 清理 hash
        window.history.replaceState(null, '', window.location.pathname);
        
        state.authed = true;
        state.userEmail = user.email;
        state.signupEmail = user.email; // 供 finishSignup 用
        
        if (type === 'recovery') {
            // 重置密码 → 跳到设密码页面
            state.signupStep = 2; // 复用 Step 2 的设密码界面
            toast('✅ 邮箱验证成功，请设置新密码', 'success');
        } else if (type === 'magiclink') {
            // 注册验证 → 跳到设密码页面
            state.signupStep = 2;
            toast('✅ 邮箱验证成功，请设置密码', 'success');
        } else {
            toast('✅ 欢迎回来！', 'success');
            LS.set('tb_auth', { email: user.email, plan: 'TRIAL', expires: null });
            navigate('home');
            return;
        }
        
        renderAuth();
    } catch (e) {
        console.error('[体测宝] Magic Link 处理失败:', e);
        toast('链接处理失败: ' + e.message, 'error');
    }
}

// ============================================
// 蜂鸣器
// ============================================
function beep(freq = 880, duration = 200) { try { const ctx = new (window.AudioContext || window.webkitAudioContext)(); const osc = ctx.createOscillator(); const gain = ctx.createGain(); osc.connect(gain); gain.connect(ctx.destination); osc.frequency.value = freq; osc.type = 'sine'; gain.gain.setValueAtTime(0.3, ctx.currentTime); osc.start(); osc.stop(ctx.currentTime + duration / 1000); osc.onended = () => ctx.close(); } catch(e) {} }

// ============================================
// 启动
// ============================================
(async function init() {
    // ① 先处理 Magic Link / 重置密码链接
    const hash = window.location.hash;
    if (hash.includes('access_token=') || hash.includes('error=')) {
        await handleMagicLinkInUrl();
    }
    
    loadFromStorage();
    if (window.SB) {
        await SB.init();
        if (SB.ready()) console.log('[体测宝] 云端已连接');
        else console.log('[体测宝] 离线模式');
    }
    
    // 自动拉云端数据
    if (window.SB && SB.ready()) {
        try {
            const sRes = await SB.syncStudents(state.students);
            const scRes = await SB.syncScores(state.scores);
            const aRes = await SB.syncAbsences(state.absences);
            
            // 🔄 Fallback：如果 cloudSync 函数报错，直接用 supabase 原始查询拉数据
            if (!sRes.data || sRes.status === 'error') {
                try {
                    const { data } = await supabase.from('students').select('*');
                    if (Array.isArray(data)) { state.students = _filterDeleted('students', data); saveStudents(); }
                    console.log('[体测宝] Fallback: 直接拉到学生', data?.length, '条');
                } catch(e) { console.warn('[体测宝] Fallback 学生失败:', e.message); }
            } else {
                state.students = sRes.data; saveStudents();
            }
            
            if (!scRes.data || scRes.status === 'error') {
                try {
                    const { data } = await supabase.from('scores').select('*');
                    if (Array.isArray(data)) { state.scores = _filterDeleted('scores', data); saveScores(); }
                    console.log('[体测宝] Fallback: 直接拉到成绩', data?.length, '条');
                } catch(e) { console.warn('[体测宝] Fallback 成绩失败:', e.message); }
            } else {
                state.scores = scRes.data; saveScores();
            }
            
            if (!aRes.data || aRes.status === 'error') {
                try {
                    const { data } = await supabase.from('absences').select('*');
                    if (Array.isArray(data)) { state.absences = _filterDeleted('absences', data); saveAbsences(); }
                } catch(e) {}
            } else {
                state.absences = aRes.data; saveAbsences();
            }
            
            const total = state.students.length + state.scores.length + state.absences.length;
            if (total > 0) toast(`☁️ 已同步 ${total} 条数据`, 'success');
        } catch(e) { console.warn('自动同步跳过:', e.message); }
    }
    
    _loadAppVersion();
    if (!state.authed) {
        renderAuth();
    } else {
        renderHome();
        if (state.userPlan === 'EXPIRED') setTimeout(addExpiredOverlay, 300);
    }
})();
