# Periscope Backend Integration Guide (Solo Leveling v2.5.4 → v2.6.0)

Paste `periscope_backend_patch.gs` into a new script file (e.g. `Periscope.gs`) inside the Solo Leveling Sheet-bound Apps Script project, then add the **3 small hooks** below to `Code.gs` and **Deploy → Manage deployments → Edit → New version** (so the existing `/exec` URL stays unchanged).

## 1. Add GET routes inside `doGet(e)`

Place right after the `getAttendance` check:

```js
if (op === 'parentLookupLearner') {
  let ssP;
  try { ssP = getDatabase(); } catch (err) { return response({ status: 'error', message: err.toString() }); }
  return response(parentLookupLearner(ssP, e.parameter));
}
if (op === 'getParentDashboard') {
  let ssP;
  try { ssP = getDatabase(); } catch (err) { return response({ status: 'error', message: err.toString() }); }
  return response(getParentDashboard(ssP, e.parameter));
}
```

## 2. Add GM ops to `GM_OPS` inside `doPost(e)`

```js
'getParentPairs', 'approveParentPair', 'declineParentPair', 'removeParentPair', 'resetParentPin'
```

## 3. Add POST route handlers inside `doPost(e)`

Inside the public ops section (before `else if (GM_OPS.indexOf(op) !== -1)`):

```js
else if (op === 'parentLookupLearner') {
  result = parentLookupLearner(ss, data);
}
else if (op === 'submitParentPairRequest') {
  result = submitParentPairRequest(ss, data);
}
else if (op === 'parentLogin') {
  result = parentLogin(ss, data);
}
else if (op === 'getParentDashboard') {
  result = getParentDashboard(ss, data);
}
else if (op === 'logoutParent') {
  result = logoutParent(data);
}
```

Inside the `GM_OPS` handler branch:

```js
else if (op === 'getParentPairs') result = getParentPairsGM(ss);
else if (op === 'approveParentPair') result = updateParentPairStatusGM(ss, data, 'APPROVED');
else if (op === 'declineParentPair') result = updateParentPairStatusGM(ss, data, 'DECLINED');
else if (op === 'removeParentPair') result = removeParentPairGM(ss, data);
else if (op === 'resetParentPin') result = resetParentPinGM(ss, data);
```

## What changes automatically

- Creates the **`ParentPairs`** sheet on first request.
- Uses **salted SHA-256 PIN hashing** and 30-day **scoped `parentToken`** sessions (never exposes other students or families).
- Returns **full `Attendance` sheet rows** (`P` / `A` / `L` / `E`), `absStreak`, teacher-configured `attendance_holidays`, and active-season + ongoing `Repeatable` quests using pure **`raw_score`**.
- **Privacy win:** `getAllData()` deliberately stays untouched and does **not** expose parent records to students.

## Optional quick teacher approval without editing Cloud Command

Until you add a "Parent Approvals" panel to Cloud/Mobile Command, you can approve or decline requests directly inside the **`ParentPairs`** Google Sheet by changing the `Status` column from `PENDING` to `APPROVED` or `DECLINED`.
