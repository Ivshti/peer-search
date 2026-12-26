var assert = require('assert')
var dgram = require('dgram')
var EventEmitter = require('events').EventEmitter
var fs = require('fs')
var http = require('http')
var path = require('path')
var vm = require('vm')

var RealTracker = require('../tracker')
var indexSource = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8')
var trackerSource = fs.readFileSync(path.join(__dirname, '../tracker.js'), 'utf8')

function createFixture(opts) {
    opts = opts || {}
    var now = 0, nextId = 0, timers = [], clients = [], dnsCalls = [], pendingDns = []

    function addTimer(fn, delay, interval) {
        var t = { id: ++nextId, at: now + (delay || 0), interval: interval || 0, fn: fn, cancelled: false, unref: function() {} }
        timers.push(t)
        return t
    }
    function clearTimer(t) { if (t) t.cancelled = true }
    function tick(ms) {
        var end = now + ms, next
        while ((next = timers.filter(function(t) {
            return !t.cancelled && t.at <= end
        }).sort(function(a, b) { return a.at - b.at || a.id - b.id })[0])) {
            var fireAt = next.at
            if (next.interval) next.at = fireAt + next.interval
            else next.cancelled = true
            now = fireAt
            next.fn()
        }
        now = end
    }
    function FakeDate(v) { return arguments.length ? new Date(v) : new Date(now) }
    FakeDate.now = function() { return now }

    function MockClient(peerId, port, torrent) {
        var self = this
        EventEmitter.call(this)
        this.peerId = peerId; this.port = port; this.torrent = torrent
        this.calls = []; this.destroyed = false; this.internalIntervals = []
        this._trackers = [{ setInterval: function(ms) { self.internalIntervals.push(ms) } }]
        clients.push(this)
    }
    MockClient.prototype = Object.create(EventEmitter.prototype)
    MockClient.prototype.start = function() {
        this.calls.push('start')
        this._trackers.forEach(function(t) { t.setInterval() })
        if (opts.onAnnounce) opts.onAnnounce(this)
    }
    MockClient.prototype.update = function() {
        this.calls.push('update')
        if (opts.onAnnounce) opts.onAnnounce(this)
    }
    MockClient.prototype.destroy = function() { this.destroyed = true }
    MockClient.prototype.emitSuccess = function(intervalSec, peers) {
        var self = this
        if (intervalSec != null) this._trackers[0].setInterval(intervalSec * 1000)
        this.emit('update', { announce: this.torrent.announce[0], complete: 1, incomplete: 1 })
        ;(peers || []).forEach(function(p) { self.emit('peer', p) })
    }

    function MockDHT() { EventEmitter.call(this); this.runs = 0 }
    MockDHT.prototype = Object.create(EventEmitter.prototype)
    MockDHT.prototype.run = function() { this.runs++ }
    MockDHT.prototype.pause = function() {}
    MockDHT.prototype.close = function() {}

    var fakeDns = {
        resolve4: function(host, cb) {
            dnsCalls.push(host)
            if (opts.deferDns) return pendingDns.push({ host: host, cb: cb })
            cb(null, ['203.0.113.10'])
        }
    }

    var trackerMod = { exports: {} }
    vm.runInNewContext(trackerSource, {
        module: trackerMod, exports: trackerMod.exports, Buffer: Buffer, Date: FakeDate,
        setTimeout: function(fn, d) { return addTimer(fn, d, 0) }, clearTimeout: clearTimer,
        require: function(n) { return n === 'bittorrent-tracker' ? MockClient : n === 'dns' ? fakeDns : require(n) }
    }, { filename: 'tracker.js' })

    var indexMod = { exports: {} }
    vm.runInNewContext(indexSource, {
        module: indexMod, exports: indexMod.exports, Buffer: Buffer, Date: FakeDate,
        setTimeout: function(fn, d) { return addTimer(fn, d, 0) }, clearTimeout: clearTimer,
        setInterval: function(fn, d) { return addTimer(fn, d, d) }, clearInterval: clearTimer,
        require: function(n) { return n === './dht' ? MockDHT : n === './tracker' ? trackerMod.exports : require(n) }
    }, { filename: 'index.js' })

    return {
        Tracker: trackerMod.exports, PeerSearch: indexMod.exports,
        clients: clients, dnsCalls: dnsCalls, pendingDns: pendingDns, tick: tick
    }
}

function encodeTrackerResp(intervalSec, peerBytes) {
    return Buffer.concat([
        Buffer.from('d8:completei1e10:incompletei1e8:intervali' + intervalSec + 'e5:peers' + peerBytes.length + ':'),
        peerBytes, Buffer.from('e')
    ])
}

var tests = [
    ['honors tracker interval across 30s ticks, pause/resume, and clamps <60s', function() {
        var f = createFixture()
        var t = new f.Tracker('https://tracker.example/announce', {}, Buffer.alloc(20, 1))
        t.run()
        assert.deepStrictEqual(f.clients[0].calls, ['start'])
        f.clients[0].emitSuccess(1800, ['192.0.2.1:6881'])
        assert.strictEqual(f.clients[0].internalIntervals.length, 0)

        for (var i = 0; i < 59; i++) f.tick(30 * 1000) // not starving: no run() calls
        assert.strictEqual(t.numRequests, 1)

        f.tick(30 * 1000) // t=1800s -> update
        assert.deepStrictEqual(f.clients[0].calls, ['start', 'update'])
        f.clients[0].emitSuccess(5, []) // clamped to 60s

        t.pause()
        f.tick(60 * 1000) // interval expires while paused -> must not announce
        assert.strictEqual(t.numRequests, 2)
        t.run() // resumed after interval elapsed -> announces immediately
        assert.strictEqual(t.numRequests, 3)
        t.close()
    }],
    ['starvation ladder: early re-announces at 1, 2, 4, 8, 16 min gaps, then interval only', function() {
        var f = createFixture({ onAnnounce: function(c) { c.emitSuccess(1800, []) } })
        var t = new f.Tracker('https://tracker.example/announce', {}, Buffer.alloc(20, 6))
        var at = []
        t.run(); at.push(0)
        for (var s = 30; s <= 7200; s += 30) {
            var before = t.numRequests
            f.tick(30 * 1000); t.run()
            if (t.numRequests !== before) at.push(s)
        }
        assert.deepStrictEqual(at, [0, 60, 180, 420, 900, 1860, 3660, 5460, 7260].filter(function(x) { return x <= 7200 }))

        // pause/run flapping must not restart the ladder; a pause of >= 5 min does
        f.tick(90 * 1000) // regular interval announce at 7260s
        t.pause(); t.run(); t.pause(); t.run()
        var n = t.numRequests
        f.tick(60 * 1000); t.run()
        assert.strictEqual(t.numRequests, n)
        t.pause(); f.tick(5 * 60 * 1000); t.run()
        assert.strictEqual(t.numRequests, n + 1)
        t.close()
    }],
    ['backs off exponentially on failures and resets on update', function() {
        var f = createFixture()
        var t = new f.Tracker('https://tracker.example/announce', {}, Buffer.alloc(20, 2))
        t.run()
        f.clients[0].emit('warning', new Error('timeout')) // 30s
        f.tick(29 * 1000); t.run(); assert.strictEqual(t.numRequests, 1)
        f.tick(1000); assert.strictEqual(t.numRequests, 2)

        f.clients[0].emit('warning', new Error('429')) // 60s
        f.tick(59 * 1000); t.run(); assert.strictEqual(t.numRequests, 2)
        f.tick(1000); assert.strictEqual(t.numRequests, 3)

        // Warning message followed synchronously by update honors update interval
        f.clients[0].emit('warning', new Error('tracker warning'))
        f.clients[0].emitSuccess(300, [])
        f.tick(299 * 1000); assert.strictEqual(t.numRequests, 3)
        f.tick(1000); assert.strictEqual(t.numRequests, 4)
        t.close()
    }],
    ['treats an announce that never completes as a failure and retries', function() {
        var f = createFixture()
        var t = new f.Tracker('https://tracker.example/announce', {}, Buffer.alloc(20, 5))
        t.run()
        for (var i = 0; i < 3; i++) { f.tick(15 * 1000); t.run() }
        assert.strictEqual(t.numRequests, 1) // still in flight at 45s
        f.tick(15 * 1000) // 60s: announce timeout -> 30s backoff
        f.tick(29 * 1000); t.run(); assert.strictEqual(t.numRequests, 1)
        f.tick(1000); assert.strictEqual(t.numRequests, 2)
        f.clients[0].emitSuccess(1800, [])
        f.tick(60 * 1000); assert.strictEqual(t.numRequests, 2) // late timer must not fire after success
        t.close()
    }],
    ['deduplicates concurrent dns lookups and skips announce if paused during dns', function() {
        var f = createFixture({ deferDns: true })
        var t = new f.Tracker('udp://tracker.example:6969/announce', {}, Buffer.alloc(20, 3))
        t.run(); t.run()
        assert.strictEqual(f.dnsCalls.length, 1)
        t.pause()
        f.pendingDns.shift().cb(null, ['203.0.113.20'])
        assert.strictEqual(f.clients.length, 0)
        t.run()
        assert.strictEqual(f.clients.length, 1)
        assert.strictEqual(f.clients[0].torrent.announce[0], 'udp://203.0.113.20:6969/announce')
        t.close()
    }],
    ['PeerSearch stops announce storm across 30s ticks, oscillations, and swarm.paused', function() {
        var f = createFixture({ onAnnounce: function(c) { c.emitSuccess(1800, ['192.0.2.5:6881']) } })
        var swarm = new EventEmitter()
        swarm.infoHash = Buffer.alloc(20, 4)
        swarm.queued = 0; swarm.paused = false; swarm.wires = []; swarm.add = function() {}

        var ps = new f.PeerSearch(['dht:' + swarm.infoHash.toString('hex'), 'tracker:https://t.example/announce'], swarm, { min: 40, max: 200 })

        for (var i = 0; i < 30; i++) {
            f.tick(1000); swarm.queued = 250; swarm.emit('wire')
            f.tick(1000); swarm.queued = 10; swarm.emit('wire-disconnect')
        }
        f.tick(3600 * 1000 - 60 * 1000)
        // starving for an hour: start + ladder re-announces at ~1, 3, 7, 15, 31 min; next is the 30-min interval
        assert.deepStrictEqual(f.clients[0].calls, ['start', 'update', 'update', 'update', 'update', 'update'])

        // Must not unpause when swarm.paused is true
        swarm.paused = true; swarm.emit('pause')
        assert.strictEqual(ps.isRunning(), false)
        swarm.queued = 0; swarm.emit('wire-disconnect')
        assert.strictEqual(ps.isRunning(), false)
        swarm.emit('close')
    }],
    ['forwards peerId/port from PeerSearch options and keeps the old defaults otherwise', function() {
        var f = createFixture()
        var swarm = new EventEmitter()
        swarm.infoHash = Buffer.alloc(20, 7)
        swarm.queued = 0; swarm.paused = false; swarm.wires = []; swarm.add = function() {}
        var src = ['tracker:https://t.example/announce']

        new f.PeerSearch(src, swarm, { min: 40, max: 150, peerId: '-qB4650-abcdefghijkl', port: 51413 })
        assert.strictEqual(f.clients[0].peerId.toString(), '-qB4650-abcdefghijkl')
        assert.strictEqual(f.clients[0].port, 51413)

        new f.PeerSearch(src, swarm, { min: 40, max: 150, peerId: 'ab'.repeat(20), port: 6882 })
        assert.strictEqual(f.clients[1].peerId.toString('hex'), 'ab'.repeat(20))
        assert.strictEqual(f.clients[1].port, 6882)

        new f.PeerSearch(src, swarm, { min: 40, max: 150 })
        assert.strictEqual(f.clients[2].peerId.toString(), '01234567890123456789')
        assert.strictEqual(f.clients[2].port, 6881)

        // invalid values fall back to the defaults
        new f.PeerSearch(src, swarm, { min: 40, max: 150, peerId: 'too-short', port: 70000 })
        assert.strictEqual(f.clients[3].peerId.toString(), '01234567890123456789')
        assert.strictEqual(f.clients[3].port, 6881)
        swarm.emit('close')
    }],
    ['announces once per udp endpoint when several tracker hostnames resolve to it', function() {
        var f = createFixture() // every hostname resolves to 203.0.113.10
        var swarm = new EventEmitter()
        swarm.infoHash = Buffer.alloc(20, 8)
        swarm.queued = 0; swarm.paused = false; swarm.wires = []; swarm.add = function() {}
        var ps = new f.PeerSearch([
            'tracker:udp://a.example:6969/announce', 'tracker:udp://b.example:6969/announce',
            'tracker:udp://c.example:1337/announce', 'tracker:https://a.example/announce'
        ], swarm, { min: 40, max: 150 })
        assert.deepStrictEqual(f.clients.map(function(c) { return c.torrent.announce[0] }), [
            'udp://203.0.113.10:6969/announce', 'udp://203.0.113.10:1337/announce', 'https://a.example/announce'
        ])
        assert.deepStrictEqual(ps.stats().map(function(s) { return s.numRequests || 0 }), [1, 0, 1, 1])
        // another PeerSearch (another torrent) announces to the endpoint too
        new f.PeerSearch(['tracker:udp://b.example:6969/announce'], swarm, { min: 40, max: 150 })
        assert.strictEqual(f.clients.length, 4)
        swarm.emit('close')
    }],
    ['real HTTP + UDP trackers throttle repeated run() and pause/run calls', function(done) {
        var httpReqs = [], udpAnnounces = 0, peers = []
        var server = http.createServer(function(req, res) {
            httpReqs.push(req.url)
            res.writeHead(200)
            res.end(encodeTrackerResp(1800, Buffer.from([192, 0, 2, 10, 0x1a, 0xe1])))
        })
        var sock = dgram.createSocket('udp4')
        sock.on('message', function(msg, rinfo) {
            var action = msg.readUInt32BE(8), txId = msg.readUInt32BE(12)
            if (action === 0) {
                var r = Buffer.alloc(16); r.writeUInt32BE(0, 0); r.writeUInt32BE(txId, 4)
                Buffer.from('0102030405060708', 'hex').copy(r, 8)
                sock.send(r, rinfo.port, rinfo.address)
            } else if (action === 1) {
                udpAnnounces++
                var r2 = Buffer.alloc(26); r2.writeUInt32BE(1, 0); r2.writeUInt32BE(txId, 4); r2.writeUInt32BE(1800, 8)
                Buffer.from([192, 0, 2, 20, 0x1a, 0xe2]).copy(r2, 20)
                sock.send(r2, rinfo.port, rinfo.address)
            }
        })
        server.listen(0, '127.0.0.1', function() {
            sock.bind(0, '127.0.0.1', function() {
                var th = new RealTracker('http://127.0.0.1:' + server.address().port + '/announce', {}, Buffer.alloc(20, 0xab))
                var tu = new RealTracker('udp://127.0.0.1:' + sock.address().port + '/announce', {}, Buffer.alloc(20, 0xcd))
                th.on('peer', function(p) { peers.push(p) })
                tu.on('peer', function(p) { peers.push(p) })
                th.run(); tu.run()
                setTimeout(function() {
                    th.run(); th.pause(); th.run()
                    tu.run(); tu.pause(); tu.run()
                    setTimeout(function() {
                        try {
                            assert.strictEqual(httpReqs.length, 1)
                            assert.strictEqual(udpAnnounces, 1)
                            assert.strictEqual(peers.length, 2)
                            th.close(); tu.close(); server.close(function() { sock.close(done) })
                        } catch (e) {
                            th.close(); tu.close(); server.close(function() { sock.close(function() { done(e) }) })
                        }
                    }, 80)
                }, 80)
            })
        })
    }]
]

;(function next(i) {
    if (i >= tests.length) return
    var name = tests[i][0], fn = tests[i][1]
    function done(err) {
        if (err) { process.exitCode = 1; console.error('not ok - ' + name); console.error(err.stack || err) }
        else console.log('ok - ' + name)
        next(i + 1)
    }
    try { if (fn.length) fn(done); else { fn(); done() } } catch (e) { done(e) }
})(0)
