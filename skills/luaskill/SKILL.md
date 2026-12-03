---
name: luaskill
description: >-
  Advanced Lua, Luau, and Roblox engineering skill. Activate across any workspace
  whenever writing, editing, debugging, optimizing, or reverse-engineering Lua/Luau
  or Roblox scripts (VM internals, upvalues, metatables, coroutines, ECS, DataStore,
  obfuscation/deobfuscation, performance/memory profiling, executor APIs, production
  resilience patterns, and conditional BAC Error Code 267 troubleshooting in README.md
  only when BAC is present).
triggers:
  - lua
  - luau
  - roblox
  - script roblox
  - doc lua
  - hieu lua
  - phan tich lua
  - viet lua
  - obfuscate
  - deobfuscate
  - mcp roblox
  - execute script
  - remote spy
  - dex explorer
  - workspace roblox
  - exploit roblox
  - executor roblox
  - getdescendants
  - RemoteEvent
  - RemoteFunction
  - roblox api
  - loadstring
  - getfenv
  - setfenv
  - metatables lua
  - coroutine lua
  - module script
  - hookfunction
  - getupvalue
  - setupvalue
  - newcclosure
  - getrawmetatable
  - bytecode lua
  - upvalue
  - decompile roblox
  - anti cheat roblox
  - BAC
  - BAC-5213
  - BAC-9221
  - Error Code 267
  - weak table
  - ECS roblox
  - signal roblox
  - promise roblox
  - datastore roblox
  - luau types
  - strict luau
---

# [ULTRA] Lua / Roblox Master Engineering Skill

> **Level: EXPERT** — Skill bien agent thanh Lua/Roblox engineer cap cao nhat,
> co kha nang doc, hieu, reverse-engineer, viet, optimize, obfuscate, exploit
> bat ky game Roblox nao. Ket hop MCP tools + nghien cuu online tu dong.

---

## MODULE A — LUA VM INTERNALS

### A.1 Architecture Overview

```
Source Code
    │ lexer + parser
    ▼
Abstract Syntax Tree (AST)
    │ code generator
    ▼
Proto (Function Prototype)
    ├─ code[]        bytecode instruction array
    ├─ k[]           constants: strings, numbers, booleans, nil
    ├─ upvalues[]    descriptors: {name, instack, idx}
    ├─ p[]           nested Proto array (inner functions)
    ├─ locvars[]     local variable debug info
    ├─ lineinfo[]    line mapping per instruction
    ├─ maxstacksize  register count needed
    ├─ numparams     fixed parameter count
    └─ is_vararg     vararg flag

LClosure (runtime closure object)
    ├─ Proto *p          → function prototype
    └─ UpVal *upvals[]   → live upvalue references
         ├─ Open   → pointer into stack slot (var in scope)
         └─ Closed → copied to heap when var leaves scope
```

### A.2 Upvalue Lifecycle

```lua
-- OPEN: f holds stack pointer to x
local x = 1
local function f() return x end
-- When block ends -> x leaves stack -> upvalue CLOSES
-- Lua copies x's value into a heap UpVal node
-- f() reads that heap node forever

-- SHARED upvalues: multiple closures → ONE UpVal node
local function outer()
    local shared = 0
    local function inc() shared += 1 end
    local function get() return shared end
    return inc, get
end
local inc, get = outer()
inc(); inc(); print(get()) -- 2

-- Executor manipulation:
-- getupvalues(fn)        → {[name]=value, ...}
-- getupvalue(fn, idx)    → (name, value)
-- setupvalue(fn, idx, v) → oldValue (affects ALL sharing closures)
```

### A.3 Bytecode Opcodes (Luau Register VM)

```
Each function: N registers R(0)..R(N-1) allocated at compile time

OPCODE       ARGS    SEMANTICS
OP_MOVE      A B     R(A) = R(B)
OP_LOADK     A Bx    R(A) = K(Bx)
OP_LOADBOOL  A B C   R(A) = Bool(B); if C then pc++
OP_LOADNIL   A B     R(A..B) = nil
OP_GETUPVAL  A B     R(A) = UpVal[B]
OP_SETUPVAL  A B     UpVal[B] = R(A)
OP_GETGLOBAL A Bx    R(A) = Gbl[K(Bx)]
OP_SETGLOBAL A Bx    Gbl[K(Bx)] = R(A)
OP_GETTABLE  A B C   R(A) = R(B)[RK(C)]
OP_SETTABLE  A B C   R(A)[RK(B)] = RK(C)
OP_NEWTABLE  A B C   R(A) = {} (B=array hint, C=hash hint)
OP_SELF      A B C   R(A+1)=R(B); R(A)=R(B)[RK(C)]  [method prep]
OP_ADD       A B C   R(A) = RK(B) + RK(C)
OP_SUB/MUL/DIV/MOD/POW  similarly...
OP_CALL      A B C   R(A..A+C-2) = R(A)(R(A+1..A+B-1))
OP_TAILCALL  A B C   tail-call optimized CALL
OP_RETURN    A B     return R(A..A+B-2)
OP_JMP       sBx     pc += sBx
OP_EQ/LT/LE  A B C   conditional: if (cmp)~=A then pc++
OP_CLOSURE   A Bx    R(A) = closure(Proto[Bx])
OP_VARARG    A B     R(A..A+B-2) = vararg
-- Luau extensions:
OP_NAMECALL  A B C   optimized obj:Method() dispatch
OP_FASTCALL  A C     inlined builtin function call
OP_COVERAGE  E       coverage instrumentation
```

### A.4 Luau Type System

```lua
--!strict

-- Union / Optional:
type StringOrNumber = string | number
type MaybeString    = string?          -- string | nil

-- Intersection (must satisfy ALL):
type Named   = { name: string }
type Aged    = { age: number }
type Person  = Named & Aged

-- Generics:
type Array<T>        = {[number]: T}
type Map<K, V>       = {[K]: V}
type Optional<T>     = T?
type Result<T, E>    = {ok: true, value: T} | {ok: false, err: E}
type Callback<T>     = (value: T) -> ()
type Predicate<T>    = (value: T) -> boolean
type Transform<A, B> = (input: A) -> B

-- Recursive types:
type JsonValue = string | number | boolean | nil
    | {[string]: JsonValue} | {JsonValue}

-- Class typing via typeof+setmetatable:
local MyClass = {}
MyClass.__index = MyClass
export type MyClass = typeof(setmetatable({} :: {
    _name  : string,
    _value : number,
    _conns : {RBXScriptConnection},
}, MyClass))

-- Generic function:
local function map<T, U>(arr: {T}, fn: (T, number) -> U): {U}
    local r: {U} = table.create(#arr)
    for i, v in ipairs(arr) do r[i] = fn(v, i) end
    return r
end

-- Typecast:
local s = (someValue :: string)    -- force-cast
local n = (someValue :: number?)   -- force-cast to number | nil
```

---

## MODULE B — DEEP METATABLE ENGINEERING

### B.1 3-Tier OOP Inheritance

```lua
-- LivingThing <- Creature <- Animal
local LivingThing = {}
LivingThing.__index = LivingThing
function LivingThing.new()
    return setmetatable({alive=true, _tag="LivingThing"}, LivingThing)
end
function LivingThing:IsAlive() return self.alive end
function LivingThing:Kill() self.alive = false end

local Creature = setmetatable({}, {__index=LivingThing})
Creature.__index = Creature
function Creature.new(speed)
    local self = LivingThing.new()
    self.speed = speed; self._tag = "Creature"
    return setmetatable(self, Creature)
end
function Creature:Move(dt) return Vector3.new(self.speed*dt, 0, 0) end

local Animal = setmetatable({}, {__index=Creature})
Animal.__index = Animal
function Animal.new(name, speed)
    local self = Creature.new(speed)
    self.name = name; self._tag = "Animal:"..name
    return setmetatable(self, Animal)
end
function Animal:Speak() print(self.name, "speaks!") end

-- Chain: dog -> Animal -> Creature -> LivingThing -> nil
local dog = Animal.new("Rex", 10)
dog:Speak()     -- Animal method
dog:Move(0.016) -- Creature method (1 level up)
dog:IsAlive()   -- LivingThing method (2 levels up)
```

### B.2 Reactive/Observable State

```lua
local function makeReactive(schema)
    local _raw = {}
    for k, v in pairs(schema) do _raw[k] = v end
    local _listeners, _middleware = {}, {}

    return setmetatable({}, {
        __index = function(_, key)
            if key == "Watch" then
                return function(_, k2, cb)
                    _listeners[k2] = _listeners[k2] or {}
                    local list = _listeners[k2]
                    table.insert(list, cb)
                    return function()
                        table.remove(list, table.find(list, cb))
                    end
                end
            elseif key == "Middleware" then
                return function(_, k2, fn) _middleware[k2] = fn end
            end
            return _raw[key]
        end,
        __newindex = function(_, key, val)
            if _middleware[key] then val = _middleware[key](val) end
            local old = _raw[key]
            if old == val then return end
            _raw[key] = val
            if _listeners[key] then
                for _, cb in ipairs(_listeners[key]) do
                    pcall(cb, val, old)
                end
            end
        end,
        __len   = function() return #_raw end,
        __pairs = function() return pairs(_raw) end,
    })
end

-- Usage:
local state = makeReactive({health=100, mana=50, speed=16})
local unsub = state:Watch("health", function(new, old)
    print(("HP: %d -> %d"):format(old, new))
end)
state:Middleware("health", function(v) return math.clamp(v, 0, 100) end)
state.health = 150   -- clamped, no change
state.health = 75    -- fires: "HP: 100 -> 75"
unsub()              -- unsubscribe
```

### B.3 Proxy with Full Metamethod Suite

```lua
local function createProxy(target, hooks)
    hooks = hooks or {}
    return setmetatable({}, {
        __index = function(self, key)
            local r = hooks.__index and hooks.__index(self, key, target)
            return r ~= nil and r or target[key]
        end,
        __newindex = function(self, key, val)
            if hooks.__newindex then
                if hooks.__newindex(self, key, val, target) == false then return end
            end
            target[key] = val
        end,
        __call      = hooks.__call or function(_, ...) return target(...) end,
        __len       = hooks.__len  or function() return #target end,
        __tostring  = hooks.__tostring or function() return tostring(target) end,
        __pairs     = function() return pairs(target) end,
        __ipairs    = function() return ipairs(target) end,
        __metatable = "PROXY",
        __eq        = function(_, b) return rawequal(target, b) end,
    })
end
```

### B.4 Deep Freeze

```lua
local function deepFreeze(t, _seen)
    _seen = _seen or {}
    if _seen[t] then return _seen[t] end
    local frozen = {}; _seen[t] = frozen
    setmetatable(frozen, {
        __index    = t,
        __newindex = function(_, k)
            error(("Attempt to modify frozen table key: '%s'"):format(tostring(k)), 2)
        end,
        __metatable = "FROZEN",
        __len       = function() return #t end,
        __pairs     = function() return pairs(t) end,
        __tostring  = function() return "[FrozenTable]" end,
    })
    for k, v in pairs(t) do
        if type(v) == "table" then rawset(t, k, deepFreeze(v, _seen)) end
    end
    return frozen
end
```

---

## MODULE C — COROUTINE & ASYNC PATTERNS

### C.1 Functional Coroutine Pipeline

```lua
local function producer(list)
    return coroutine.create(function()
        for _, v in ipairs(list) do coroutine.yield(v) end
    end)
end
local function filterCo(src, pred)
    return coroutine.create(function()
        while true do
            local ok, v = coroutine.resume(src)
            if not ok or v == nil then return end
            if pred(v) then coroutine.yield(v) end
        end
    end)
end
local function mapCo(src, fn)
    return coroutine.create(function()
        while true do
            local ok, v = coroutine.resume(src)
            if not ok or v == nil then return end
            coroutine.yield(fn(v))
        end
    end)
end
local function takeCo(src, n)
    return coroutine.create(function()
        local c = 0
        while c < n do
            local ok, v = coroutine.resume(src)
            if not ok or v == nil then return end
            c += 1; coroutine.yield(v)
        end
    end)
end
local function collect(src)
    local t = {}
    while true do
        local ok, v = coroutine.resume(src)
        if not ok or v == nil then break end
        table.insert(t, v)
    end
    return t
end
-- Squares of first 5 even numbers from 1..100:
-- collect(takeCo(mapCo(filterCo(producer(range), even), sq), 5))
-- = {4, 16, 36, 64, 100}
```

### C.2 Full Promise Implementation

```lua
local Promise = {}
Promise.__index = Promise

function Promise.new(executor)
    local self = setmetatable({
        _status="pending", _value=nil, _then={}, _catch={}
    }, Promise)
    task.spawn(function()
        local function resolve(v)
            if self._status~="pending" then return end
            self._status="fulfilled"; self._value=v
            for _, cb in ipairs(self._then) do task.spawn(cb, v) end
        end
        local function reject(r)
            if self._status~="pending" then return end
            self._status="rejected"; self._value=r
            for _, cb in ipairs(self._catch) do task.spawn(cb, r) end
        end
        local ok, err = pcall(executor, resolve, reject)
        if not ok then reject(err) end
    end)
    return self
end
function Promise:andThen(fn)
    return Promise.new(function(res, rej)
        local function h(v)
            local ok, r = pcall(fn, v)
            if ok then res(r) else rej(r) end
        end
        if self._status=="fulfilled" then task.spawn(h, self._value)
        elseif self._status=="pending" then table.insert(self._then, h) end
    end)
end
function Promise:catch(fn)
    if self._status=="rejected" then task.spawn(fn, self._value) end
    table.insert(self._catch, fn); return self
end
function Promise:finally(fn) self:andThen(fn):catch(fn); return self end
function Promise.resolve(v) return Promise.new(function(r) r(v) end) end
function Promise.reject(e)  return Promise.new(function(_, r) r(e) end) end
function Promise.delay(s)   return Promise.new(function(r) task.delay(s, r) end) end
function Promise.all(ps)
    return Promise.new(function(res, rej)
        local results = table.create(#ps); local done = 0
        for i, p in ipairs(ps) do
            p:andThen(function(v)
                results[i] = v; done += 1
                if done == #ps then res(results) end
            end):catch(rej)
        end
    end)
end
function Promise.race(ps)
    return Promise.new(function(res, rej)
        for _, p in ipairs(ps) do p:andThen(res):catch(rej) end
    end)
end
```

### C.3 Priority Task Scheduler

```lua
local Scheduler = {}
Scheduler.__index = Scheduler
Scheduler.Priority = {CRITICAL=0, HIGH=1, NORMAL=2, LOW=3, IDLE=4}

function Scheduler.new(budgetFrac)
    budgetFrac = budgetFrac or 0.5
    return setmetatable({
        _q      = {[0]={}, [1]={}, [2]={}, [3]={}, [4]={}},
        _budget = (1/60) * budgetFrac,
        _stats  = {ran=0, skipped=0},
    }, Scheduler)
end
function Scheduler:Enqueue(fn, priority, ...)
    local args = {...}
    local wrap = next(args) ~= nil and function() fn(table.unpack(args)) end or fn
    table.insert(self._q[priority or 2], wrap)
end
function Scheduler:RunFrame()
    local deadline = os.clock() + self._budget
    for p = 0, 4 do
        local q = self._q[p]
        while #q > 0 do
            if p > 0 and os.clock() >= deadline then
                self._stats.skipped += 1; break
            end
            local ok, err = pcall(table.remove(q, 1))
            self._stats.ran += 1
            if not ok then warn("[Scheduler]", err) end
        end
    end
end
function Scheduler:ConnectHeartbeat()
    return game:GetService("RunService").Heartbeat:Connect(function()
        self:RunFrame()
    end)
end
```

---

## MODULE D — ROBLOX ADVANCED PATTERNS

### D.1 Entity-Component System (ECS)

```lua
local World = {}
World.__index = World

function World.new()
    return setmetatable({
        _ents={}, _comps={}, _sys={}, _nextId=0, _kill={}
    }, World)
end
function World:Entity()
    self._nextId += 1; self._ents[self._nextId] = true
    return self._nextId
end
function World:Add(id, ctype, data)
    self._comps[ctype] = self._comps[ctype] or {}
    self._comps[ctype][id] = data
end
function World:Get(id, ctype)
    local m = self._comps[ctype]; return m and m[id]
end
function World:Remove(id, ctype)
    if self._comps[ctype] then self._comps[ctype][id] = nil end
end
function World:Destroy(id) table.insert(self._kill, id) end
function World:Query(...)
    local types, results = {...}, {}
    local primary = self._comps[types[1]]
    if not primary then return results end
    for id in pairs(primary) do
        local row, valid = {id}, true
        for i = 1, #types do
            local m = self._comps[types[i]]
            if not m or not m[id] then valid=false; break end
            table.insert(row, m[id])
        end
        if valid then table.insert(results, row) end
    end
    return results
end
function World:System(fn, priority)
    table.insert(self._sys, {fn=fn, p=priority or 0})
    table.sort(self._sys, function(a, b) return a.p < b.p end)
end
function World:Step(dt)
    for _, id in ipairs(self._kill) do
        self._ents[id] = nil
        for _, m in pairs(self._comps) do m[id] = nil end
    end
    self._kill = {}
    for _, s in ipairs(self._sys) do pcall(s.fn, self, dt) end
end

-- Component type constants:
local POS="Position"; local VEL="Velocity"; local HP="Health"
local world = World.new()

world:System(function(w, dt)  -- Physics
    for _, _, pos, vel in w:Query(POS, VEL) do
        pos.x += vel.x*dt; pos.y += vel.y*dt; pos.z += vel.z*dt
    end
end, 0)

world:System(function(w, dt)  -- Regen
    for _, _, hp in w:Query(HP) do
        if hp.cur < hp.max then hp.cur = math.min(hp.max, hp.cur+5*dt) end
    end
end, 1)
```

### D.2 DataStore Manager (Production)

```lua
local DSM = {}
DSM.__index = DSM
local DS = game:GetService("DataStoreService")

local function retry(fn, maxTries)
    local lastErr
    for i = 1, maxTries do
        local budget = DS:GetRequestBudgetForRequestType(
            Enum.DataStoreRequestType.SetIncrementAsync)
        if budget < 5 then task.wait(2^(i-1)); continue end
        local ok, res = pcall(fn)
        if ok then return res end
        lastErr = res
        warn(("[DSM] Attempt %d/%d: %s"):format(i, maxTries, tostring(res)))
        if i < maxTries then task.wait(2^(i-1)) end
    end
    error("[DSM] All retries failed: "..tostring(lastErr))
end

local function deepMerge(def, loaded)
    local r = {}
    for k, v in pairs(def) do
        if type(v) == "table" then
            r[k] = deepMerge(v, type(loaded)=="table" and loaded[k] or nil)
        else
            r[k] = (type(loaded)=="table" and loaded[k]~=nil) and loaded[k] or v
        end
    end
    return r
end

function DSM.new(name, schema)
    local self = setmetatable({
        _store=DS:GetDataStore(name), _schema=schema, _cache={}
    }, DSM)
    task.spawn(function() while task.wait(60) do self:FlushAll() end end)
    game:BindToClose(function() self:FlushAll() end)
    return self
end
function DSM:Load(key)
    if self._cache[key] then return self._cache[key].data end
    local raw = retry(function() return self._store:GetAsync(key) end, 5)
    local data = deepMerge(self._schema, raw)
    self._cache[key] = {data=data, dirty=false, savedAt=os.time()}
    return data
end
function DSM:Mutate(key, fn)
    local d = self:Load(key); fn(d); self._cache[key].dirty = true
end
function DSM:Save(key)
    local e = self._cache[key]
    if not e or not e.dirty or e.lock then return end
    e.lock = true
    local ok, err = pcall(retry, function()
        self._store:SetAsync(key, e.data)
    end, 5)
    e.lock = false
    if ok then e.dirty=false; e.savedAt=os.time()
    else warn("[DSM] Save failed:", key, err) end
end
function DSM:FlushAll()
    for key in pairs(self._cache) do
        if self._cache[key].dirty then
            task.spawn(function() self:Save(key) end)
        end
    end
end
```

### D.3 Client-Server State Replication

```lua
-- SERVER:
local RepServer = {}
RepServer.__index = RepServer
function RepServer.new(remote)
    return setmetatable({
        _remote=remote, _state={}, _dirty={},
        _schema={},  -- [key]={validate, serialize}
    }, RepServer)
end
function RepServer:Define(key, validator, serializer)
    self._schema[key] = {
        validate  = validator  or function() return true end,
        serialize = serializer or function(v) return v end,
    }
end
function RepServer:Set(key, value)
    assert(self._schema[key], "Undefined key: "..key)
    assert(self._schema[key].validate(value), "Invalid value for: "..key)
    if self._state[key] ~= value then
        self._state[key] = value; self._dirty[key] = true
    end
end
function RepServer:Flush(players)
    if not next(self._dirty) then return end
    local packet = {}
    for k in pairs(self._dirty) do
        packet[k] = self._schema[k].serialize(self._state[k])
    end
    self._dirty = {}
    for _, pl in ipairs(players) do
        self._remote:FireClient(pl, "STATE_UPDATE", packet)
    end
end

-- CLIENT:
local RepClient = {}
RepClient.__index = RepClient
function RepClient.new(remote)
    local self = setmetatable({_state={}, _listeners={}}, RepClient)
    remote.OnClientEvent:Connect(function(evtType, data)
        if evtType == "STATE_UPDATE" then
            for key, value in pairs(data) do
                local old = self._state[key]
                self._state[key] = value
                if self._listeners[key] then
                    for _, cb in ipairs(self._listeners[key]) do
                        pcall(cb, value, old)
                    end
                end
            end
        end
    end)
    return self
end
function RepClient:Get(key) return self._state[key] end
function RepClient:Subscribe(key, cb)
    self._listeners[key] = self._listeners[key] or {}
    table.insert(self._listeners[key], cb)
    if self._state[key] ~= nil then task.spawn(cb, self._state[key], nil) end
    return function()
        local t = self._listeners[key]
        if t then table.remove(t, table.find(t, cb)) end
    end
end
```

---

## MODULE E — OBFUSCATION & DEOBFUSCATION

### E.1 Obfuscation Techniques

```lua
-- TECHNIQUE 1: XOR String Encryption
local function xorEncrypt(str, key)
    key = key or 0xAB
    local bytes = {str:byte(1, -1)}
    for i, b in ipairs(bytes) do
        bytes[i] = bit32.bxor(b, bit32.bxor(key, i % 256))
    end
    return bytes
end
-- Runtime decryptor (embed as code string):
-- (function(t,k)
--   local r={}
--   for i,b in ipairs(t) do r[i]=string.char(bit32.bxor(b,bit32.bxor(k,i%256))) end
--   return table.concat(r)
-- end)({72,101,...}, 0xAB)

-- TECHNIQUE 2: Control Flow Flattening (State Machine)
--[[
BEFORE:
  if condA then blockA() elseif condB then blockB() else blockC() end
  blockD()

AFTER:
  local _s = 0
  local _D = {
    [0]=function() if condA then _s=1 elseif condB then _s=2 else _s=3 end end,
    [1]=function() blockA(); _s=4 end,
    [2]=function() blockB(); _s=4 end,
    [3]=function() blockC(); _s=4 end,
    [4]=function() blockD(); _s=-1 end,
  }
  repeat _D[_s]() until _s == -1
]]

-- TECHNIQUE 3: Number Obfuscation
local numObf = {
    function(n) return ("(%d+%d)"):format(n//2, n-n//2) end,
    function(n) return ("bit32.bxor(%d,%d)"):format(bit32.bxor(n,0xBEEF), 0xBEEF) end,
    function(n) return ("math.floor(%d+0.0)"):format(n) end,
}

-- TECHNIQUE 4: Identifier Munging (visually confusing)
local function makeId(n)
    local chars = "IlO0il"
    local r = ""
    repeat
        r = chars:sub((n%#chars)+1,(n%#chars)+1)..r
        n = n // #chars
    until n == 0
    return "_"..r
end

-- TECHNIQUE 5: Closure wrapping (hide origin)
-- BEFORE:  function foo(x) return x+1 end
-- AFTER:
local foo; do
    local _add = function(a, b) return a + b end
    foo = function(x) return _add(x, 1) end
end

-- TECHNIQUE 6: VM protection layer
-- Encode entire script as encoded bytecode table
-- Custom mini-VM interprets at runtime
-- Requires executor loadstring to actually work

-- TECHNIQUE 7: Anti-tamper checksum
local function checksumFn(fn)
    if not dumpstring then return nil end
    local bc = dumpstring(fn)
    local hash = 0
    for i = 1, #bc do
        hash = bit32.bxor(hash * 31, bc:byte(i))
    end
    return hash
end
```

### E.2 Deobfuscation Methodology

```lua
-- STEP 1: Pattern detection
-- Find via regex:
--   Encrypted strings:  (function%(t,k%).*end%)%({.*},%)
--   State machine:      repeat _D%[_s%]%(%) until _s==-1
--   XOR numbers:        bit32%.bxor%(%d+,%d+%)

-- STEP 2: Constant propagation
-- Evaluate at analysis time:
--   (function() return 42 end)() -> 42
--   bit32.bxor(A, B) where A,B known -> computed value
--   string.char(72,101,108,...) -> "Hel..."

-- STEP 3: Upvalue extraction (executor)
local function dumpUpvalues(fn, depth)
    depth = depth or 0
    local result = {}; local i = 1
    while true do
        local name, val = debug.getupvalue(fn, i)
        if not name then break end
        result[i] = {name=name, val=val, type=type(val)}
        if type(val) == "function" and depth < 3 then
            result[i].inner = dumpUpvalues(val, depth+1)
        end
        i += 1
    end
    return result
end

-- STEP 4: Execution trace
local _log = {}
debug.sethook(function(evt)
    if evt == "call" then
        local info = debug.getinfo(2, "nSl")
        table.insert(_log, {
            name=info.name, src=info.short_src,
            line=info.currentline, t=tick()
        })
    end
end, "c")
-- ... run target code ...
debug.sethook()
-- Analyze _log to reconstruct control flow graph
```

---

## MODULE F — EXECUTOR INTERNALS

### F.1 Complete API Reference

```
ENVIRONMENT:
  getgenv()                          global executor env (persistent)
  getrenv()                          Roblox _G equivalent
  getsenv(scriptInst)                specific script environment
  getfenv(fnOrLevel)                 function environment table

UPVALUES:
  getupvalues(fn)                    {[name]=value, ...}
  getupvalue(fn, idx)                (name, value)
  setupvalue(fn, idx, newVal)        oldValue
  getupvalue_count(fn)               count of upvalues

CLOSURES:
  newcclosure(luaFn)                 C-closure wrapper (hides from iscclosure)
  clonefunction(fn)                  independent copy of function
  iscclosure(fn)  /  islclosure(fn)  bool
  checkcaller()                      true if executor is the caller

HOOKING:
  hookfunction(target, hook)         returns original function
  replaceclosure(target, new)        returns original
  restorefunction(fn)                reverts hook
  hookmetamethod(obj, method, hook)  returns original metamethod

METATABLE BYPASS:
  getrawmetatable(obj)               actual mt (ignores __metatable guard)
  setrawmetatable(obj, mt)           force-set metatable
  getnamecallmethod()                method name inside __namecall hook

CONSTANTS / PROTOS:
  getconstants(fn)                   {value, ...}  (k[] array)
  setconstant(fn, idx, val)          ()
  getprotos(fn)                      {fn, ...}     (p[] array)
  getproto(fn, idx, activated?)      fn

INSTANCES:
  gethiddenproperty(inst, prop)      (value, isHidden)
  sethiddenproperty(inst, prop, val) ()
  getproperties(inst)                {[prop]=value, ...}
  getcallbackvalue(inst, cbName)     fn | nil
  getinstances()                     ALL instances in Lua VM memory
  getnilinstances()                  instances with nil parent

SCRIPTS:
  getscripts()                       all Script/LocalScript/ModuleScript
  getloadedmodules()                 all require()'d modules
  decompile(fn)                      Lua source string
  dumpstring(fn)                     raw bytecode string

FILESYSTEM:
  readfile(path)    writefile(path,content)    appendfile(path,content)
  isfile(path)      isfolder(path)
  listfiles(path)   makefolder(path)   delfolder(path)   delfile(path)

HTTP (executor-dependent):
  request({Url, Method, Headers, Body})  ->  {StatusCode, Body, Headers}
```

### F.2 Universal __namecall Hook

```lua
local mt   = getrawmetatable(game)
local orig = mt.__namecall

mt.__namecall = newcclosure(function(self, ...)
    local method = getnamecallmethod()
    local class  = self.ClassName
    local args   = {...}

    -- SPY RemoteEvent:FireServer
    if method == "FireServer" and class == "RemoteEvent" then
        local parts = table.create(#args)
        for i, a in ipairs(args) do parts[i] = tostring(a) end
        print(("[SPY-RE] %s(%s)"):format(self:GetFullName(), table.concat(parts, ", ")))
    end

    -- SPY RemoteFunction:InvokeServer
    if method == "InvokeServer" and class == "RemoteFunction" then
        local result = orig(self, ...)
        print(("[SPY-RF] %s -> %s"):format(self:GetFullName(), tostring(result)))
        return result
    end

    -- GODMODE: block TakeDamage on LocalPlayer
    if method == "TakeDamage" and class == "Humanoid" then
        local lp = game:GetService("Players").LocalPlayer
        if lp.Character and self:IsDescendantOf(lp.Character) then
            return  -- blocked
        end
    end

    -- ANTI-TELEPORT: block unwanted TeleportService calls
    if method == "Teleport" or method == "TeleportToPlaceInstance" then
        warn(("[TELEPORT BLOCKED] %s on %s"):format(method, tostring(self)))
        return
    end

    return orig(self, ...)
end)
```

### F.3 Deep Instance Scanner

```lua
local function fullScan()
    local r = {re={}, rf={}, scripts={}, nilInst={}}
    local all = (getinstances and getinstances()) or game:GetDescendants()

    for _, inst in ipairs(all) do
        local ok, path = pcall(function() return inst:GetFullName() end)
        path = ok and path or "[err]"
        local c = inst.ClassName

        if c == "RemoteEvent"      then table.insert(r.re, path)
        elseif c == "RemoteFunction" then table.insert(r.rf, path)
        elseif c == "LocalScript" or c == "Script" or c == "ModuleScript" then
            table.insert(r.scripts, {class=c, path=path, disabled=inst.Disabled})
        end
        if inst.Parent == nil then
            table.insert(r.nilInst, {class=c, name=inst.Name})
        end
    end

    table.sort(r.re); table.sort(r.rf)
    print(("RE:%d | RF:%d | Scripts:%d | NilInst:%d"):format(
        #r.re, #r.rf, #r.scripts, #r.nilInst))
    for _, p in ipairs(r.re) do print("  [RE]", p) end
    for _, p in ipairs(r.rf) do print("  [RF]", p) end
    return r
end
```

---

## MODULE G — MCP TOOLS COMPLETE REFERENCE

### G.1 All 21 MCP Tools

| Tool | Key Args | Returns | Purpose |
|------|----------|---------|---------|
| list-clients | {} | [{id,name}] | Enumerate clients |
| set-active-client | {clientId} | ok | Select target |
| get-game-info | {} | {PlaceId,Name,...} | Game identity |
| execute | {code} | {output,error} | Run inline Lua |
| execute-file | {filePath} | {output,error} | Run from file |
| get-console-output | {} | [{msg,level,ts}] | Read console |
| get-script-content | {path} | {source} | Get source code |
| get-data-by-code | {code} | {data} | Return value |
| search-instances | {query,searchIn,searchType} | [inst] | Find instances |
| script-grep | {pattern,caseSensitive} | [match] | Regex search |
| semantic-search-scripts | {query} | [{script,score}] | AI search |
| get-descendants-tree | {path} | tree | Full tree dump |
| ensure-remote-spy | {} | ok | Start spy |
| get-remote-spy-logs | {} | [log] | Read spy data |
| clear-remote-spy-logs | {} | ok | Clear logs |
| block-remote | {remoteName} | ok | Block a remote |
| ignore-remote | {remoteName} | ok | Exclude from spy |
| screenshot-window | {} | imagePath | Take screenshot |
| list-roblox-windows | {} | [window] | All windows |
| type-text-box | {text,instancePath} | ok | Input text |
| click-button | {instancePath} | ok | Click UI element |

### G.2 Game Intel Dump Script

```lua
-- Run via execute tool for full game intelligence
local HS = game:GetService("HttpService")
local LP = game:GetService("Players").LocalPlayer
local data = {
    game = {
        name=game.Name, placeId=game.PlaceId, gameId=game.GameId,
        version=game.PlaceVersion, creatorId=game.CreatorId,
        creatorType=tostring(game.CreatorType),
    },
    player = {
        name=LP.Name, userId=LP.UserId,
        age=LP.AccountAge, membership=tostring(LP.MembershipType),
    },
    remotes={}, scripts={},
}
for _, v in ipairs(game:GetDescendants()) do
    if v:IsA("RemoteEvent") then
        table.insert(data.remotes, {type="RE", path=v:GetFullName()})
    elseif v:IsA("RemoteFunction") then
        table.insert(data.remotes, {type="RF", path=v:GetFullName()})
    elseif v:IsA("LocalScript") or v:IsA("Script") then
        table.insert(data.scripts, {class=v.ClassName, path=v:GetFullName()})
    end
end
table.sort(data.remotes, function(a,b) return a.path < b.path end)
print(HS:JSONEncode(data))
print("Remotes:", #data.remotes, "| Scripts:", #data.scripts)
```

### G.3 Exploitation Workflows

```
WORKFLOW A: Full Recon
  1. list-clients → set-active-client
  2. get-game-info
  3. get-descendants-tree {game}
  4. search-instances {RemoteEvent, game, ClassName}
  5. search-instances {RemoteFunction, game, ClassName}
  6. semantic-search-scripts {"admin OR anticheat OR currency"}
  7. screenshot-window

WORKFLOW B: Remote Isolation
  1. ensure-remote-spy + clear-remote-spy-logs
  2. User performs ONE specific action
  3. get-remote-spy-logs → identify exact remote + schema
  4. execute {replay with inferred args}
  5. get-console-output → verify result

WORKFLOW C: Script Reverse Engineering
  1. semantic-search-scripts {"damage health kill"}
  2. get-script-content for each hit
  3. Annotate and analyze source
  4. script-grep {"TakeDamage|health|damage"}
  5. execute {inject hook}
  6. get-console-output → analyze hook logs

WORKFLOW D: Memory Scan + Nil Instance Hunt
  1. execute {getinstances() scan script}
  2. get-console-output → look for hidden remotes with nil parent
  3. execute {getnilinstances() filter}
  4. Analyze hidden instances
```

---

## MODULE H — RESEARCH ENGINE

### H.1 Source Database

| Priority | Source | URL | Query Style |
|----------|--------|-----|-------------|
| 1 | Roblox API Ref | create.roblox.com/docs/reference/engine | site:create.roblox.com {Class} |
| 2 | Roblox DevHub | create.roblox.com/docs | site:create.roblox.com {topic} |
| 3 | DevForum | devforum.roblox.com | site:devforum.roblox.com {problem} |
| 4 | Lua 5.1 Manual | www.lua.org/manual/5.1 | Direct URL |
| 5 | Luau Docs | luau.org | site:luau.org {feature} |
| 6 | Luau RFC | github.com/luau-lang/luau/rfcs | GitHub listing |
| 7 | Wally Packages | wally.run | wally.run/?q={name} |
| 8 | GitHub OSS | github.com | github roblox {feature} luau |

### H.2 Query Templates

```
API lookup:
  "site:create.roblox.com {ClassName} {Method}"
  "roblox {ServiceName} {operation} API reference"

Error debug:
  'site:devforum.roblox.com "{exact error}"'
  'roblox luau "{error}" fix 2024'

Exploit:
  "roblox executor {technique} lua tutorial"
  "hookfunction getrawmetatable roblox 2024"

Game-specific:
  "roblox {game name} script github pastebin"

Packages:
  "wally.run {feature}"
  "github roblox-{feature} luau module"
```

### H.3 Research Protocol

```
UNKNOWN API:
  1. search_web: "site:create.roblox.com {ClassName}"
  2. read_url_content: top result
  3. Extract: signature, params, returns, security level, deprecated?
  4. Verify via execute

ANY ERROR:
  1. search_web: exact error string in quotes
  2. read_url_content: devforum threads
  3. Synthesize fix → test via execute

UNKNOWN MECHANIC:
  1. semantic-search-scripts in game first
  2. search_web if not found locally
  3. Combine findings → implement
```

---

## MODULE I — PERFORMANCE & MEMORY

### I.1 Benchmark Framework

```lua
local function bench(name, fn, iters)
    iters = iters or 10000
    for i = 1, iters//10 do fn(i) end  -- warmup
    collectgarbage("collect")
    local mem0 = collectgarbage("count")
    local t0 = os.clock()
    for i = 1, iters do fn(i) end
    local elapsed = os.clock() - t0
    return {
        name=name, iters=iters,
        avgUs=elapsed/iters*1e6,
        ops=math.floor(iters/elapsed),
        memKB=collectgarbage("count")-mem0,
    }
end

local function suite(tests, iters)
    local results = {}
    for _, t in ipairs(tests) do
        table.insert(results, bench(t.name, t.fn, iters))
    end
    table.sort(results, function(a,b) return a.avgUs < b.avgUs end)
    print(("%-36s|%10s|%13s|%9s"):format("Test","avg(μs)","ops/s","mem(KB)"))
    print(string.rep("-", 72))
    for _, r in ipairs(results) do
        print(("%-36s|%10.3f|%13d|%9.2f"):format(
            r.name, r.avgUs, r.ops, r.memKB))
    end
end

suite({
    {name="table.create(10)",     fn=function() return table.create(10) end},
    {name="{} literal",           fn=function() return {} end},
    {name="string.format %d",     fn=function(i) return string.format("%d",i) end},
    {name="tostring(number)",     fn=function(i) return tostring(i) end},
    {name="local math.sin",       fn=(function() local s=math.sin
                                        return function(i) return s(i) end end)()},
    {name="global math.sin",      fn=function(i) return math.sin(i) end},
    {name="t[#t+1]=v",            fn=function() local t={} t[#t+1]=1 end},
    {name="table.insert",         fn=function() local t={} table.insert(t,1) end},
    {name="pcall overhead",       fn=function() pcall(function()end) end},
    {name="task.spawn overhead",  fn=function() task.spawn(function()end) end},
}, 100000)
```

### I.2 Memory Leak Detection

```lua
local MemWatch = {}
MemWatch.__index = MemWatch
function MemWatch.new() return setmetatable({snaps={}}, MemWatch) end
function MemWatch:Snap(label)
    collectgarbage("collect")
    table.insert(self.snaps, {
        label=label, t=tick(),
        mem=collectgarbage("count"),
        insts=(getinstances and #getinstances()) or -1,
    })
end
function MemWatch:Report()
    if #self.snaps < 2 then return warn("[MemWatch] Need >=2 snapshots") end
    local first = self.snaps[1]
    print("=== MEMORY REPORT ===")
    for i = 2, #self.snaps do
        local s, p = self.snaps[i], self.snaps[i-1]
        local flag = (s.mem-p.mem > 5120 or s.insts-p.insts > 500) and " *** LEAK?" or ""
        print(("[%s] %.1fKB (Δ%+.1f / total%+.1f) | insts Δ%+d%s"):format(
            s.label, s.mem, s.mem-p.mem, s.mem-first.mem, s.insts-p.insts, flag))
    end
end

--[[
Common Roblox leak patterns:

1. UNCONNECTED EVENTS (never disconnected)
   BAD:  RunService.Heartbeat:Connect(fn)
   GOOD: local conn = ...:Connect(fn) -- conn:Disconnect() on cleanup

2. CIRCULAR REFERENCES (blocks GC)
   BAD:  a.ref = b; b.ref = a
   GOOD: setmetatable({}, {__mode="v"}) for one side

3. UNBOUNDED TABLES
   BAD:  local cache = {}
         event:Connect(function(d) cache[#cache+1]=d end)
   GOOD: Ring buffer with fixed max size

4. UNPARENTED INSTANCES IN CLOSURES
   BAD:  local p = Instance.new("Part") -- stored, never destroyed
   GOOD: p.Parent = workspace; p:Destroy() when done
]]
```

---

## MODULE J — REVERSE ENGINEERING PIPELINE

### J.1 Systematic RE Checklist

```
PHASE 1: PASSIVE RECON (5-10 min)
  [ ] list-clients → set-active-client
  [ ] get-game-info (PlaceId, creator, version)
  [ ] search_web: "{game} roblox exploit script github"
  [ ] get-descendants-tree workspace
  [ ] get-descendants-tree ReplicatedStorage
  [ ] get-descendants-tree StarterPlayerScripts
  [ ] screenshot-window (visual baseline)

PHASE 2: NETWORK MAPPING (10-20 min)
  [ ] ensure-remote-spy
  [ ] ignore-remote {high-freq noise remotes}
  [ ] Trigger each game feature while spy active
  [ ] get-remote-spy-logs → categorize:
      - remoteName → game action
      - arg schema per remote
      - frequency pattern (high=noise, low=critical)
  [ ] block-remote {heartbeat/position spam}
  [ ] clear-remote-spy-logs → repeat per mechanic

PHASE 3: CODE ANALYSIS (10-30 min)
  [ ] semantic-search-scripts: "currency coins gems cash"
  [ ] semantic-search-scripts: "damage health kill die"
  [ ] semantic-search-scripts: "admin rank permission ban kick"
  [ ] semantic-search-scripts: "anti cheat detect exploit"
  [ ] script-grep: "FireServer|InvokeServer"
  [ ] script-grep: "require("
  [ ] get-script-content for each key script
  [ ] Annotate: function→purpose→network calls

PHASE 4: EXPLOITATION
  [ ] Identify weakest server validation
  [ ] Test: wrong arg types (does server validate?)
  [ ] Test: rapid fire (rate limiting?)
  [ ] Test: unexpected state (state checks?)
  [ ] Minimal PoC → execute → get-console-output → iterate
  [ ] screenshot-window → document

PHASE 5: DOCUMENT
  [ ] Remote map: name → action → schema
  [ ] Validation gaps found
  [ ] Anti-cheat mechanisms
  [ ] Final exploit code (clean + annotated)
```

### J.2 Remote Replay Framework

```lua
local RR = {}
RR.__index = RR
function RR.new() return setmetatable({_cache={}}, RR) end

function RR:Resolve(path)
    if self._cache[path] then return self._cache[path] end
    local inst = game
    for part in path:gmatch("[^.]+") do
        if part ~= "game" then
            inst = inst:FindFirstChild(part)
            if not inst then error("[RR] Not found: "..part.." in "..path) end
        end
    end
    assert(inst:IsA("RemoteEvent") or inst:IsA("RemoteFunction"),
        "[RR] Not a remote: "..path)
    self._cache[path] = inst; return inst
end

function RR:Fire(path, args, count, interval)
    local remote = self:Resolve(path)
    count = count or 1; interval = interval or 0
    for i = 1, count do
        if remote:IsA("RemoteEvent") then
            pcall(remote.FireServer, remote, table.unpack(args))
        else
            pcall(function()
                local r = remote:InvokeServer(table.unpack(args))
                print("[RR] Result:", r)
            end)
        end
        if interval > 0 and i < count then task.wait(interval) end
    end
end

function RR:Flood(path, args, rps, duration)
    local iv = 1/rps; local endT = tick()+duration; local n = 0
    while tick() < endT do
        pcall(function() self:Resolve(path):FireServer(table.unpack(args)) end)
        n += 1; task.wait(iv)
    end
    print(("[RR:Flood] %d calls to %s at %.1f/s"):format(n, path, n/duration))
end

-- Singleton:
local Replay = RR.new()
-- Replay:Fire("ReplicatedStorage.Remotes.Purchase", {"Sword", 1, "shop"})
-- Replay:Flood("ReplicatedStorage.Remotes.Coin", {10}, 5, 10)
```

---

## MODULE K — PRODUCTION BOILERPLATES

### K.1 ModuleScript (Strict + Full Lifecycle)

```lua
--!strict
-- MODULE: [Name] | VERSION: 1.0.0 | AUTHOR: [Author]

local Module = {}
Module.__index = Module

local RunService        = game:GetService("RunService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Players           = game:GetService("Players")

local IS_SERVER = RunService:IsServer()
local IS_CLIENT = RunService:IsClient()
local IS_STUDIO = RunService:IsStudio()
local LOG       = "[Module]"

export type Config = {debug: boolean?, maxRetries: number?, timeout: number?}
export type ModuleType = typeof(setmetatable({} :: {
    _cfg  : Config,
    _conns: {RBXScriptConnection},
    _ready: boolean,
}, Module))

local _inst: ModuleType? = nil

local function log(lvl: string, ...: any)
    local m = ("%s[%s] %s"):format(LOG, lvl,
        table.concat(table.pack(...) :: any, " "))
    if lvl == "ERROR" then error(m, 2)
    elseif lvl == "WARN" then warn(m)
    elseif IS_STUDIO then print(m) end
end

function Module.new(cfg: Config?): ModuleType
    return setmetatable({
        _cfg=cfg or {debug=false, maxRetries=3, timeout=30},
        _conns={} :: {RBXScriptConnection},
        _ready=false,
    } :: any, Module) :: ModuleType
end

function Module.getInstance(cfg: Config?): ModuleType
    if not _inst then _inst = Module.new(cfg) end
    return _inst
end

function Module.Init(self: ModuleType): ModuleType
    if self._ready then log("WARN","Already initialized"); return self end
    log("INFO","Initializing")
    self._ready = true
    -- setup logic here
    return self  -- chainable
end

function Module._conn(self: ModuleType, sig: RBXScriptSignal, fn: (...any)->())
    local c = sig:Connect(fn)
    table.insert(self._conns, c)
    return c
end

function Module.Destroy(self: ModuleType)
    log("INFO","Destroying")
    for _, c in ipairs(self._conns) do c:Disconnect() end
    table.clear(self._conns)
    self._ready = false
    setmetatable(self :: any, nil)
end

return Module
```

### K.2 LocalScript Template

```lua
--!nonstrict
local Players          = game:GetService("Players")
local RunService       = game:GetService("RunService")
local ReplicatedStorage= game:GetService("ReplicatedStorage")
local UIS              = game:GetService("UserInputService")
local TweenService     = game:GetService("TweenService")

local LP      = Players.LocalPlayer
local PGui    = LP:WaitForChild("PlayerGui")
local Char    = LP.Character or LP.CharacterAdded:Wait()
local Hum     = Char:WaitForChild("Humanoid") :: Humanoid
local HRP     = Char:WaitForChild("HumanoidRootPart") :: BasePart

local Remotes = ReplicatedStorage:WaitForChild("Remotes", 30)
local conns: {RBXScriptConnection} = {}
local function conn(sig, fn) table.insert(conns, sig:Connect(fn)) end

conn(LP.CharacterAdded, function(char: Model)
    Char = char
    Hum  = char:WaitForChild("Humanoid") :: Humanoid
    HRP  = char:WaitForChild("HumanoidRootPart") :: BasePart
end)

conn(RunService.Heartbeat, function(dt: number)
    -- frame logic here
end)

conn(UIS.InputBegan, function(inp: InputObject, proc: boolean)
    if proc then return end
    if inp.KeyCode == Enum.KeyCode.E then
        -- interact
    end
end)
```

---

## QUICK REFERENCE — GOTCHAS & EDGE CASES

```lua
-- [1] # is UNDEFINED for sparse tables
local t = {1, 2, nil, 4}; print(#t)  -- could be 2 or 4!

-- [2] NaN detection (NaN != NaN)
local nan = 0/0
print(nan == nan)   -- false
print(nan ~= nan)   -- true (use this to detect NaN)

-- [3] String comparison is lexicographic
print("10" < "9")   -- TRUE! ("1" < "9")
print(10 < 9)       -- false (numeric)

-- [4] rawget/rawset bypass ALL metamethods
rawget(t, "k")           -- skips __index
rawset(t, "k", v)        -- skips __newindex
rawequal(a, b)           -- skips __eq
rawlen(t)                -- skips __len

-- [5] Weak tables prevent memory leaks in caches
local weakV = setmetatable({}, {__mode="v"})  -- weak values
local weakK = setmetatable({}, {__mode="k"})  -- weak keys
local weakKV= setmetatable({}, {__mode="kv"}) -- both weak

-- [6] Localize globals in hot loops (3-5x speedup)
local sin = math.sin
local abs = math.abs
for i = 1, 1e6 do sin(abs(i)) end

-- [7] Integer vs float division (Luau)
print(7 // 2)   -- 3   (floor integer division)
print(7 / 2)    -- 3.5 (float division)

-- [8] table.move for fast bulk operations
local copy = table.move(src, 1, #src, 1, {})

-- [9] bit32 vs Luau native bitwise
bit32.bxor(a, b)  -- Lua 5.1 compatible
a ~ b             -- Luau native (same result, faster)
a & b             -- AND (Luau native)
a | b             -- OR  (Luau native)
a << n            -- left shift
a >> n            -- right shift

-- [10] NEVER use deprecated timing
-- WRONG: wait(t)    spawn(fn)    delay(t, fn)
-- RIGHT: task.wait(t)  task.spawn(fn)  task.delay(t, fn)  task.defer(fn)
```

---

## MODULE L — BAC ANTI-CHEAT PLAYBOOK (ERROR CODE 267)

> **CHỈ SỬ DỤNG KHI GẶP BAC:** Chỉ kích hoạt module này và đọc [README.md](./README.md) khi gặp kick **`CODE BAC-XXXX (Error Code: 267)`** hoặc đã xác nhận game dùng hệ thống BAC (network wrapper bọc Luraph/trap remote hoặc hidden client AC quét `FindService`/metatable).
> **Game không có BAC -> BỎ QUA hoàn toàn Module L và `README.md`, dùng workflow tiêu chuẩn ở các Module A–K.**

**5 quy tắc chung chỉ áp dụng khi game có BAC:**
1. **Không gọi trực tiếp network wrapper bị bọc trap (vd `Packages.Net` / `sleitnick_net` Luraph):** Wrapper có thể âm thầm bắn trap remote theo phiên (kick trễ ~10–20s). Luôn trích `RemoteEvent`/`RemoteFunction` từ upvalue của module/controller game (`debug.getupvalue` / `debug.getupvalues`) hoặc `getgc(false)` read-only.
2. **Cấm gọi `game:GetService("VirtualUser")` và `game:GetService("VirtualInputManager")`:** Client AC ẩn quét `game:FindService(...)` (~45–60s -> `CODE BAC-*`). Chỉ dùng `FindService` khi kiểm tra; chống AFK bằng disable `LocalPlayer.Idled` connections (kèm restore khi cleanup).
3. **Không bật `remote-spy` (Cobalt / `__namecall` hook) khi test live chống kick:** Hook metatable tự kích hoạt kick. Trace bằng `writefile`/`appendfile` + watcher `CoreGui.RobloxPromptGui.promptOverlay.ErrorPrompt`.
4. **Không `setreadonly` / ghi đè module game:** Giữ nguyên bảng readonly, chỉ đọc state nội bộ read-only (`debug.getupvalue`) và đồng bộ timing theo `RunService.Heartbeat` / `workspace:GetServerTimeNow()`.
5. **Soak-test tối thiểu 65–90s + lưu file UTF-8 không BOM:** Kick BAC có thể trễ gần 1 phút; UTF-8 BOM (`EF BB BF`) làm `execute-file` lỗi `loadstring`. Chi tiết probe và code mẫu nằm trong [README.md](./README.md).

---

## MODULE M — PRODUCTION ARCHITECTURE & RESILIENCE PATTERNS

> Các mẫu thiết kế Luau/Roblox cấp production để script chạy ổn định dài giờ, đa executor, không đứng frame, không treo `InvokeServer`, không trùng vòng lặp khi inject lại.

### M.1 Thread Identity Context Manager (`withIdentity` / `asGame` / `asUi`)

Nhiều module nội bộ của game (`require` module game, gọi `UIManager`, loader nội bộ) yêu cầu thread identity `2` (game), trong khi gắn UI vào `CoreGui` cần identity `8` (executor). Luôn chuẩn hóa alias đa executor, dùng weak-key table nhớ identity theo coroutine nếu thiếu getter, và khôi phục identity bằng `xpcall` + `table.pack` (bảo toàn cả `nil` giữa tuple):

```lua
local function firstFn(...)
    for i = 1, select("#", ...) do
        local v = select(i, ...)
        if type(v) == "function" then return v end
    end
    return nil
end

local rawGetId = firstFn(get_thread_identity, getthreadidentity, getidentity, getthreadcontext, syn and syn.get_thread_identity)
local rawSetId = firstFn(set_thread_identity, setthreadidentity, setidentity, setthreadcontext, syn and syn.set_thread_identity)
local knownIdentity = setmetatable({}, { __mode = "k" })

local Compat = { GAME_IDENTITY = 2 }

function Compat.identity()
    if not rawGetId then return knownIdentity[coroutine.running()] end
    local ok, v = pcall(rawGetId)
    return (ok and type(v) == "number") and v or nil
end

Compat.baseIdentity = Compat.identity()
Compat.UI_IDENTITY = (Compat.baseIdentity and Compat.baseIdentity > 2) and Compat.baseIdentity or 8

function Compat.setIdentity(n)
    if not rawSetId or not pcall(rawSetId, n) then return false end
    if not rawGetId then
        knownIdentity[coroutine.running()] = n
        return true
    end
    local now = Compat.identity()
    return now == nil or now == n
end

function Compat.withIdentity(n, fn, ...)
    local before = Compat.identity()
    if before == n or not rawSetId or not Compat.setIdentity(n) then
        return fn(...)
    end
    local packed = table.pack(xpcall(fn, debug.traceback, ...))
    if before ~= nil then Compat.setIdentity(before) end
    if not packed[1] then error(packed[2], 0) end
    return table.unpack(packed, 2, packed.n)
end

function Compat.asGame(fn, ...) return Compat.withIdentity(Compat.GAME_IDENTITY, fn, ...) end
function Compat.asUi(fn, ...)   return Compat.withIdentity(Compat.UI_IDENTITY, fn, ...) end
```

### M.2 Deadline-Bounded `InvokeServer` & Non-Idempotent Guard

`RemoteFunction:InvokeServer` không có timeout native — nếu server bỏ qua hoặc lag, coroutine sẽ treo vĩnh viễn. Giải pháp: yield caller + hẹn giờ `task.delay` đánh thức, đồng thời khóa `abandoned[guardKey]` cho route không idempotent (mua đồ, fusion, trade) và phân biệt rõ lỗi chưa gửi (`WasSent == false`) với lỗi timeout sau khi đã gửi:

```lua
local ABANDON_TTL = 60
local IDEMPOTENT = { ["Equip"] = true, ["Unequip"] = true }
local abandoned = {}
local inflightByThread = setmetatable({}, { __mode = "k" })

local function wasSent(ok, reason)
    if ok then return true end
    local s = tostring(reason)
    return not (
        string.find(s, "remote_not_found:", 1, true) == 1
        or string.find(s, "remote_type:", 1, true) == 1
        or string.find(s, "invoke_in_flight:", 1, true) == 1
    )
end

local function invokeWithDeadline(remote, name, seconds, guardKey, ...)
    if not remote then return false, "remote_not_found:" .. tostring(name) end
    if not remote:IsA("RemoteFunction") then
        return false, string.format("remote_type:%s:%s", tostring(name), remote.ClassName)
    end
    local key = (guardKey == false) and nil or (guardKey or (not IDEMPOTENT[name] and name or nil))
    if key and abandoned[key] then
        if os.clock() - abandoned[key] < ABANDON_TTL then
            return false, "invoke_in_flight:" .. name
        end
        abandoned[key] = nil
    end

    local caller = coroutine.running()
    local args = table.pack(...)
    local state = { done = false, timedOut = false, waiting = false, stamp = nil }
    local packed
    if key then inflightByThread[caller] = { key = key, state = state } end

    local function wake()
        if state.waiting and coroutine.status(caller) == "suspended" then
            state.waiting = false
            task.spawn(caller)
        end
    end

    task.spawn(function()
        local res = table.pack(pcall(remote.InvokeServer, remote, table.unpack(args, 1, args.n)))
        if state.timedOut then
            if key and abandoned[key] == state.stamp then abandoned[key] = nil end
            return
        end
        packed = res
        state.done = true
        wake()
    end)

    if not state.done then
        local timer = task.delay(math.max(0.1, seconds or 10), function()
            if state.done then return end
            task.wait()
            if state.done then return end
            state.timedOut, state.stamp = true, os.clock()
            if key then abandoned[key] = state.stamp end
            wake()
        end)
        state.waiting = true
        coroutine.yield()
        state.waiting = false
        if not state.timedOut then pcall(task.cancel, timer) end
    end
    inflightByThread[caller] = nil

    if state.timedOut then return false, "invoke_timeout:" .. name end
    if not packed or not packed[1] then return false, tostring(packed and packed[2]) end
    return true, table.unpack(packed, 2, packed.n)
end

-- Gọi hàm này trước khi task.cancel(thread) để nhả lock in-flight sạch sẽ:
local function releaseInflight(thread)
    local entry = thread and inflightByThread[thread]
    if entry and abandoned[entry.key] == entry.state.stamp then
        abandoned[entry.key] = nil
    end
    if thread then inflightByThread[thread] = nil end
end
```

### M.3 Frame-Budgeted Coroutine Scheduler & Reversible Property Ownership

Khi quét/tối ưu hàng nghìn Instance trong `Workspace` (FPS boost, ẩn map/part):
- **Không** gọi `GetDescendants()` quét 1 phát trong 1 frame → dùng **explicit stack** trong coroutine, resume trên `Heartbeat` theo ngân sách kép `maxStepsPerFrame` **và** `maxFrameSeconds` (vd `0.002s`), mỗi bước `coroutine.yield()`.
- **Conflict Relinquishment**: Lưu `{ original, applied }` cho mỗi `(instance, prop)`. Nếu đọc lại thấy `current ~= prior.applied` (tức game đã tự ghi đè lại property đó) → đánh dấu vào bảng weak-key `relinquished[instance][prop] = true` và ngừng tranh chấp.
- **Ẩn/tháo an toàn & hoàn tác sạch**: Ưu tiên `LocalTransparencyModifier = 1` thay vì sửa `Transparency`; dùng `gethiddenproperty`/`sethiddenproperty` làm fallback; khi tạm detach dùng sentinel `DETACHED = {}` cho `Parent = nil` và bỏ qua lỗi `"is locked, current parent: NULL"` lúc restore.

```lua
local DETACHED = {}
local saved, relinquished = {}, setmetatable({}, { __mode = "k" })

local function readProp(inst, prop)
    local ok, v = pcall(function() return inst[prop] end)
    if not ok and type(gethiddenproperty) == "function" then
        ok, v = pcall(gethiddenproperty, inst, prop)
    end
    return ok, v
end

local function writeProp(inst, prop, val)
    local real = (val == DETACHED) and nil or val
    local ok, err = pcall(function() inst[prop] = real end)
    if not ok and type(sethiddenproperty) == "function" then
        ok, err = pcall(sethiddenproperty, inst, prop, real)
    end
    return ok, err
end

local function setManaged(inst, prop, val)
    if relinquished[inst] and relinquished[inst][prop] then return false end
    local ok, cur = readProp(inst, prop)
    local props = saved[inst]
    local prior = props and props[prop]
    if prior and ok and cur ~= prior.applied then
        -- Game reclaimed ownership -> relinquish instead of fighting it
        relinquished[inst] = relinquished[inst] or {}
        relinquished[inst][prop] = true
        props[prop] = nil
        if next(props) == nil then saved[inst] = nil end
        return false
    end
    if ok and cur ~= val and writeProp(inst, prop, val) then
        props = props or {}
        props[prop] = { original = prior and prior.original or cur, applied = val }
        saved[inst] = props
        return true
    end
    return false
end

-- Time-sliced traversal (chạy từng lát trên RunService.Heartbeat):
local function makeScanner(roots, applyFn)
    return coroutine.create(function()
        local stack = table.clone(roots)
        while #stack > 0 do
            local obj = table.remove(stack)
            if obj.Parent or obj == workspace or obj == game:GetService("Lighting") then
                applyFn(obj)
                for _, ch in ipairs(obj:GetChildren()) do
                    stack[#stack + 1] = ch
                end
            end
            coroutine.yield()
        end
    end)
end

local function stepWorker(worker, maxSteps, maxSeconds)
    local start, count = os.clock(), 0
    while worker and count < maxSteps and (os.clock() - start) < maxSeconds do
        local ok, err = coroutine.resume(worker)
        if not ok then error(err, 0) end
        count += 1
        if coroutine.status(worker) == "dead" then return nil end
    end
    return worker
end
```

### M.4 Sentinel-Based Upvalue Route Discovery & Self-Healing Cache

Khi game đổi tên/hash các `RemoteEvent`/`RemoteFunction` và giữ map thật trong upvalue của router: **không hardcode index** (`getupvalue(fn, 3)` rất dễ vỡ sau update). Duyệt DFS có giới hạn độ sâu `depth`, chống vòng lặp bằng `seen[fn]`, nhận diện bảng map bằng **Sentinel Matching** (≥ 2 tên route chuẩn trỏ tới `Instance` remote), cache lại và cho phép `rediscover()` có cooldown nếu remote bị recreate:

```lua
local function isRemote(v)
    return typeof(v) == "Instance"
        and (v:IsA("RemoteEvent") or v:IsA("RemoteFunction") or v:IsA("UnreliableRemoteEvent"))
end

local function looksLikeRouteMap(tbl, sentinels, minHits)
    local hits = 0
    for _, key in ipairs(sentinels) do
        local ok, v = pcall(rawget, tbl, key)
        if ok and isRemote(v) then
            hits += 1
            if hits >= (minHits or 2) then return true end
        end
    end
    return false
end

local function scanUpvaluesForMap(fn, sentinels, seen, depth)
    if type(fn) ~= "function" or seen[fn] then return nil end
    seen[fn] = true
    local nested = {}
    for i = 1, 40 do
        local ok, v = pcall(debug.getupvalue, fn, i)
        if not ok then break end
        if type(v) == "table" and looksLikeRouteMap(v, sentinels, 2) then
            return v
        elseif type(v) == "function" and depth > 0 then
            nested[#nested + 1] = v
        end
    end
    for _, inner in ipairs(nested) do
        local found = scanUpvaluesForMap(inner, sentinels, seen, depth - 1)
        if found then return found end
    end
    return nil
end
```

### M.5 Expiring Latch (Zero-Timer Metatable TTL Cache)

Bảng boolean tự hết hạn sau `ttl` giây bằng `__index` / `__newindex` — chống spam mua đồ, spam remote hoặc trùng request mà không cần spawn timer hay dọn rác thủ công:

```lua
local function expiringLatch(ttl)
    local store = {}
    return setmetatable({}, {
        __index = function(_, key)
            local at = store[key]
            if at ~= nil and (os.clock() - at) < ttl then
                return true
            end
            return nil
        end,
        __newindex = function(_, key, value)
            store[key] = value and os.clock() or nil
        end,
    })
end

-- Usage:
local pendingBuy = expiringLatch(60)
if not pendingBuy["apple"] then
    pendingBuy["apple"] = true
    -- buy("apple")
end
```

### M.6 Single-Instance Lifecycle (`runId` / `JobId`), Generation Cancellation & Supervisor

Chống "zombie loops" khi re-execute hoặc teleport đổi server:
1. **Session & Run Guard**: Lưu `getgenv().MyJobId = game.JobId` và `getgenv().MyRunId = tick()`. Khi `JobId` đổi → quét sạch UI/state cũ; mọi loop/connection đều kiểm tra `Alive() == (getgenv().MyRunId == myRunId)`.
2. **Generation / Epoch Cancellation**: Mỗi controller giữ `_generation` (tăng khi `Stop()`) và `_epoch` (tăng khi `ForceReset()`). Mọi bước async kiểm tra `generation == self._generation` trước và sau mỗi lệnh yield; nếu lệch thì thoát sạch không ghi state bẩn.
3. **Supervisor Watchdog & Degraded Mode**: Một vòng giám sát kiểm tra `HasPendingWork()` và `steps`: nếu pending treo quá ngưỡng (vd `30s`) → gọi `Abandon()` (`task.cancel` + `ForceReset` + `releaseInflight`); nếu 1 subsystem phụ lỗi liên tiếp (vd không vào được nhà) → chuyển trạng thái `degraded` để vẫn chạy phần việc còn lại thay vì dừng hẳn.

```lua
local genv = getgenv and getgenv() or _G
if genv.MyJobId ~= game.JobId then
    -- Dọn sạch UI/state còn sót từ server cũ
    genv.MyLoaded = nil
end
genv.MyJobId = game.JobId
local myRunId = tick()
genv.MyRunId = myRunId
local function Alive() return genv.MyRunId == myRunId end

-- Pattern Generation Cancellation trong Controller:
function Controller:Stop()
    self.running = false
    self._generation += 1
end

function Controller:ForceReset()
    self._generation += 1
    self._epoch += 1
    if self._pending and self._pending.thread and coroutine.status(self._pending.thread) ~= "dead" then
        releaseInflight(self._pending.thread)
        pcall(task.cancel, self._pending.thread)
    end
    self._pending = nil
    self.busy = false
end
```

### M.7 Neutral vs Hard Failure Backoff & Affinity Scheduling

Khi lập lịch lặp cho nhiều tác vụ:
- **Tách loại lỗi**:
  - *Neutral failure* (`cancelled`, `occupied`, `invoke_in_flight`, `character_changed`) → retry ngắn cố định (vd `10s`), chỉ phạt nhẹ ưu tiên sau ≥ 2 lần liên tiếp.
  - *Hard failure* (rejected, timeout, missing) → **exponential backoff** `math.min(120, baseDelay * 3 ^ (fails - 1))`, xóa ngay khi chạy thành công.
  - **Prune định kỳ** (vd mỗi `60s`, quên key quá `600s`) để map `retryAt`/`failCount` không phình RAM khi chạy 24/7.
- **Affinity & Overlap**: Cộng thưởng điểm ưu tiên cho tác vụ cùng vị trí hiện tại (`score -= 100`) để giảm teleport; chạy song song tác vụ nhẹ (companion) trong lúc đang đứng đợi tác vụ theo thời gian tại cùng địa điểm, kèm strike counter tự tắt companion nếu lỗi liên tiếp.

### M.8 Field-Tested Roblox Utilities

1. **360° Raycast Clearance Sweep** (chọn hướng thoáng nhất trước khi ném đồ / dash / spawn vật thể):
   ```lua
   local function findClearestYaw(root, excludeList, range)
       local params = RaycastParams.new()
       params.FilterType = Enum.RaycastFilterType.Exclude
       params.FilterDescendantsInstances = excludeList
       params.RespectCanCollide = true
       local spread = { -35, -17.5, 0, 17.5, 35 }
       local origin = root.Position
       local _, baseYaw = root.CFrame:ToOrientation()
       baseYaw = math.deg(baseYaw)
       local function clearance(yaw)
           local best = range
           for _, off in ipairs(spread) do
               local dir = CFrame.Angles(0, math.rad(yaw + off), 0).LookVector * range
               local hit = workspace:Raycast(origin, dir, params)
               if hit and hit.Distance < best then best = hit.Distance end
           end
           return best
       end
       local bestYaw, bestDist = baseYaw, clearance(baseYaw)
       for step = 1, 15 do
           if bestDist >= range then break end
           local yaw = baseYaw + step * 22.5
           local d = clearance(yaw)
           if d > bestDist then bestYaw, bestDist = yaw, d end
       end
       return bestYaw, bestDist
   end
   ```

2. **Discord Webhook `multipart/form-data` kèm PNG từ Roblox Thumbnail API** (không lo link CDN chết):
   - Fetch `https://thumbnails.roblox.com/v1/assets?assetIds=<id>&size=420x420&format=Png` → kiểm tra `body.data[1].state == "Completed"` → tải `imageUrl` → verify magic bytes `png:sub(1, 4) == "\137PNG"`.
   - Đóng gói `Content-Type: multipart/form-data; boundary=<B>` gồm 2 part: `name="payload_json"` (embed đặt `thumbnail = { url = "attachment://icon.png" }`) và `name="files[0]"; filename="icon.png"` (`Content-Type: image/png`).

3. **Log Rate-Limiter (`logEvery`) & Deduplication Ring Buffer**:
   - Dùng `lastLogAt[key]` + `os.clock()` để chặn spam log/webhook theo chu kỳ `seconds`.
   - Gom log trùng trong cửa sổ `60s` bằng cách tăng `entry.count += 1` thay vì nhét thêm dòng, giới hạn ring buffer `MAX_LINES = 200`.

4. **Headless Low-CPU Overlay & Anti-Tamper**:
   - Dùng `cloneref(service)`, ưu tiên parent `gethui()` → `CoreGui` → `PlayerGui` (test bằng probe `ScreenGui` nhỏ trước khi cache).
   - Khi chạy farm headless đa acc: gọi `RunService:Set3dRenderingEnabled(false)` (luôn nhớ bật lại `true` trong `Destroy()`), dùng `UIScale` tự co giãn theo `AbsoluteSize`, và kiểm tra định kỳ `0.5s` nếu UI bị gỡ/ẩn/hạ `DisplayOrder` thì `rebuild()`.
   - *Lưu ý:* Không hardcode webhook ẩn hay `VirtualUser` nếu target là game dùng BAC (xem Module L).

---

## CRITICAL RULES (ALWAYS APPLY)

> **RULE 1 — pcall EVERY risky operation:**
> ```lua
> local ok, result = pcall(function() return dangerousOp() end)
> if not ok then warn("[ERR]", result) end
> ```

> **RULE 2 — Disconnect ALL connections on cleanup:**
> ```lua
> local conns = {}
> table.insert(conns, event:Connect(handler))
> -- Cleanup:
> for _, c in ipairs(conns) do c:Disconnect() end
> ```

> **RULE 3 — task.* only, never deprecated timing:**
> ```lua
> task.wait(t)    task.spawn(fn)    task.delay(t,fn)    task.defer(fn)
> ```

> **RULE 4 — Pre-allocate tables when size is known:**
> ```lua
> local t = table.create(n)        -- n nils pre-allocated
> local t = table.create(n, val)   -- n `val` pre-allocated
> ```

> **RULE 5 — Weak tables for caches to avoid leaks:**
> ```lua
> local cache = setmetatable({}, {__mode="v"})
> ```

> **RULE 6 — Localize globals before hot loops:**
> ```lua
> local sin = math.sin; local floor = math.floor
> for i = 1, 1e6 do floor(sin(i)) end
> ```

> **RULE 7 — Use table.concat for heavy string building:**
> ```lua
> local parts = table.create(n)
> for i = 1, n do parts[i] = tostring(items[i]) end
> local result = table.concat(parts, ", ")
> ```
