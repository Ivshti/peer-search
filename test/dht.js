var assert = require('assert')
var EventEmitter = require('events').EventEmitter
var fs = require('fs')
var path = require('path')
var vm = require('vm')

var dhtSource = fs.readFileSync(path.join(__dirname, '../dht.js'), 'utf8')

function createFixture() {
    var now = 0, nextId = 0, timers = [], instances = []

    function addTimer(fn, delay) {
        var t = { id: ++nextId, at: now + (delay || 0), fn: fn, cancelled: false, unref: function() {} }
        timers.push(t)
        return t
    }
    function clearTimer(t) { if (t) t.cancelled = true }
    function tick(ms) {
        var end = now + ms, next
        while ((next = timers.filter(function(t) { return !t.cancelled && t.at <= end })
            .sort(function(a, b) { return a.at - b.at || a.id - b.id })[0])) {
            next.cancelled = true
            now = next.at
            next.fn()
        }
        now = end
    }
    function FakeDate(v) { return arguments.length ? new Date(v) : new Date(now) }
    FakeDate.now = function() { return now }

    function MockDHT(opts) {
        EventEmitter.call(this)
        this.opts = opts; this.lookups = []; this.destroyed = false
        instances.push(this)
    }
    MockDHT.prototype = Object.create(EventEmitter.prototype)
    MockDHT.prototype.lookup = function(infoHash, cb) {
        var l = { infoHash: infoHash, at: now, cb: cb, aborted: false }
        this.lookups.push(l)
        return function() { l.aborted = true }
    }
    MockDHT.prototype.destroy = function(cb) { this.destroyed = true; if (cb) cb() }

    var mod = { exports: {} }
    vm.runInNewContext(dhtSource, {
        module: mod, exports: mod.exports, Buffer: Buffer, Date: FakeDate, console: console,
        setTimeout: addTimer, clearTimeout: clearTimer,
        require: function(n) { return n === 'bittorrent-dht' ? MockDHT : require(n) }
    }, { filename: 'dht.js' })

    return { DHT: mod.exports, instances: instances, tick: tick, now: function() { return now } }
}

var IH = 'aa'.repeat(20)

// index.js calls run() every 30 s while the swarm is starving
function starve(f, d, seconds, finishLookups) {
    for (var s = 0; s < seconds; s += 30) {
        f.tick(30 * 1000)
        if (finishLookups) finishLookups()
        d.run()
    }
}

var tests = [
    ['looks up again while starving: 1, 2, 4, 8 min after the previous lookup finished, then every 15 min', function() {
        var f = createFixture()
        var d = new f.DHT(IH, {})
        var dht = f.instances[0]
        function finish() {
            dht.lookups.forEach(function(l) { if (!l.done) { l.done = true; l.cb(null, 0) } })
        }
        d.run()
        f.tick(1500)
        assert.strictEqual(dht.lookups.length, 1)
        starve(f, d, 3600, finish)
        var starts = dht.lookups.map(function(l) { return l.at })
        // a lookup "finishes" at the next 30 s tick; the next one starts on the first run() after the gap
        var gaps = starts.slice(1).map(function(s, i) { return (s - starts[i]) / 1000 })
        assert.deepStrictEqual(gaps.slice(0, 5), [91.5, 150, 270, 510, 930]) // the first includes the 1.5 s start delay
        assert.ok(dht.lookups.length <= 8, 'no more than ~8 lookups in the first hour, got ' + dht.lookups.length)
        d.close()
    }],
    ['does not start another lookup while one is in progress', function() {
        var f = createFixture()
        var d = new f.DHT(IH, {})
        d.run(); f.tick(1500)
        starve(f, d, 1800, null)
        assert.strictEqual(f.instances[0].lookups.length, 1)
        d.close()
    }],
    ['pause aborts the lookup after a grace period; run after pause looks up again right away', function() {
        var f = createFixture()
        var d = new f.DHT(IH, {})
        var dht = f.instances[0]
        d.run(); f.tick(1500)
        d.pause()
        assert.strictEqual(dht.lookups[0].aborted, false)
        f.tick(1500)
        assert.strictEqual(dht.lookups[0].aborted, true)
        d.run(); f.tick(1500)
        assert.strictEqual(dht.lookups.length, 2)
        d.close()
        assert.strictEqual(dht.destroyed, true)
    }]
]

;(function next(i) {
    if (i >= tests.length) return
    var name = tests[i][0], fn = tests[i][1]
    try { fn(); console.log('ok - ' + name) }
    catch (e) { process.exitCode = 1; console.error('not ok - ' + name); console.error(e.stack || e) }
    next(i + 1)
})(0)
