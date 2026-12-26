var trackerCli = require('bittorrent-tracker')
var EventEmitter = require('events').EventEmitter
var dns = require('dns')
var net = require('net')
var url = require('url')

var DEFAULT_INTERVAL = 30 * 60 * 1000
var MIN_INTERVAL = 60 * 1000
var MAX_INTERVAL = 24 * 60 * 60 * 1000
var BACKOFF_BASE = 30 * 1000
var BACKOFF_MAX = 30 * 60 * 1000
// bittorrent-tracker's HTTP client sets no request timeout; don't let a hung announce block us forever
var ANNOUNCE_TIMEOUT = 60 * 1000
// While the swarm keeps asking for peers (run() is called while not paused), allow a few early re-announces
// on top of the tracker's interval: 1, 2, 4, 8, 16 min after the previous announce (never sooner than the
// tracker's "min interval", when it sends one), then only the regular interval. The ladder restarts only
// after the swarm was satisfied (paused) for STARVE_RESET_AFTER, so pause/run flapping can't turn it into a storm.
var STARVE_LADDER = [60, 120, 240, 480, 960].map(function(s) { return s * 1000 })
var STARVE_RESET_AFTER = 5 * 60 * 1000

// Used when the caller passes no peerId/port (unchanged from earlier versions)
var DEFAULT_PEER_ID = Buffer.from('01234567890123456789')
var DEFAULT_PORT = 6881

var hosts = {}

// peerId: a 20-byte Buffer, a 20-character string (e.g. torrent-stream's "-XX0000-" + 12 chars) or 40 hex chars
function toPeerId(id)
{
    if (Buffer.isBuffer(id)) return id.length === 20 ? id : null
    if (typeof id !== 'string') return null
    if (/^[0-9a-fA-F]{40}$/.test(id)) return Buffer.from(id, 'hex')
    var buf = Buffer.from(id, 'utf8')
    return buf.length === 20 ? buf : null
}

function toPort(port)
{
    port = Number(port)
    return port > 0 && port < 65536 && Math.floor(port) === port ? port : null
}

function clampInterval(ms)
{
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return DEFAULT_INTERVAL
    return Math.min(Math.max(ms, MIN_INTERVAL), MAX_INTERVAL)
}

function resolveAnnounce(announce, cb)
{
    var parsed = url.parse(announce)
    var host = parsed.hostname
    if (parsed.protocol !== 'udp:' || !host || net.isIP(host)) return cb(announce)

    var cached = hosts[host]
    if (cached && cached.expires > Date.now()) return cb(cached.ip ? announce.replace(host, cached.ip) : null)

    dns.resolve4(host, function(err, ips) {
        var ip = !err && ips && ips.length ? ips[0] : null
        if (err && err.code !== 'ENOTFOUND' && err.code !== 'ENODATA') ip = host
        hosts[host] = { ip: ip, expires: Date.now() + (ip ? 10 * 60 * 1000 : 60 * 1000) }
        cb(ip ? announce.replace(host, ip) : null)
    })
}

function Tracker(url, opts, infoHash)
{
    var self = this;
    EventEmitter.call(this);
    
    opts = opts || {}
    var peerId = toPeerId(opts.peerId) || DEFAULT_PEER_ID
    var port = toPort(opts.port) || DEFAULT_PORT
    var endpoints = opts.endpoints // shared by the trackers of one PeerSearch: resolved udp endpoint -> Tracker
    var client, closed, paused, resolving, inFlight, inFlightTimer, hasSucceeded, timer
    var failures = 0
    var intervalMs = DEFAULT_INTERVAL
    var nextAnnounceAt = 0
    var lastAnnounceAt = 0
    var minIntervalMs = 0
    var starveStep = 0
    var pausedAt = 0

    // earliest time an early (starvation) re-announce is allowed, or Infinity
    function earlyAllowedAt() {
        if (!hasSucceeded || failures || starveStep >= STARVE_LADDER.length) return Infinity
        var gap = Math.max(STARVE_LADDER[starveStep], minIntervalMs)
        if (gap >= intervalMs) return Infinity
        return lastAnnounceAt + gap
    }

    function clearTimer() {
        if (timer) { clearTimeout(timer); timer = null }
    }

    function clearInFlight() {
        inFlight = false
        if (inFlightTimer) { clearTimeout(inFlightTimer); inFlightTimer = null }
    }

    function scheduleNext() {
        clearTimer()
        if (closed || paused || resolving || inFlight) return
        timer = setTimeout(function() {
            timer = null
            maybeAnnounce()
        }, Math.max(0, nextAnnounceAt - Date.now()))
        if (timer.unref) timer.unref()
    }

    function onBackoff() {
        failures++
        nextAnnounceAt = Date.now() + Math.min(BACKOFF_BASE * Math.pow(2, failures - 1), BACKOFF_MAX)
        scheduleNext()
    }

    function onUpdate() {
        if (closed) return
        clearInFlight()
        hasSucceeded = true
        failures = 0
        // intervalMs was already set through the tracker's setInterval() hook below
        nextAnnounceAt = Date.now() + intervalMs
        scheduleNext()
    }

    function onWarning() {
        if (closed || !inFlight) return
        clearInFlight()
        onBackoff()
    }

    function maybeAnnounce() {
        if (closed || paused || resolving || inFlight) return
        if (Date.now() < nextAnnounceAt) {
            if (!timer) scheduleNext()
            return
        }

        resolving = true
        resolveAnnounce(url, function(announce) {
            resolving = false
            if (closed || paused) return
            if (!announce) return onBackoff()

            // Several tracker hostnames often point at one UDP endpoint; announcing to each of them
            // is the same request repeated (and gets the client IP rate-limited), so only the first one stays
            var endpoint = !client && endpoints && /^udp:\/\/([^\/]+)/.exec(announce)
            if (endpoint) {
                var owner = endpoints[endpoint[1]]
                if (owner && owner !== self) {
                    self.duplicateOf = owner.url
                    return self.close()
                }
                endpoints[endpoint[1]] = self
            }

            if (!client) {
                client = new trackerCli(peerId, port, { infoHash: infoHash, announce: [announce] })
                if (Array.isArray(client._trackers)) {
                    if (!client._trackers.length) {
                        client.on('warning', function() {})
                        client.destroy()
                        client = null
                        closed = true
                        return
                    }
                    // Take over interval scheduling so Tracker honors pause() and backoff
                    client._trackers.forEach(function(t) {
                        t.setInterval = function(ms) {
                            if (ms != null && ms > 0) intervalMs = clampInterval(ms)
                        }
                        // HTTP trackers may send "min interval"; bittorrent-tracker doesn't expose it
                        if (typeof t._onAnnounceResponse === 'function') {
                            var origOnAnnounce = t._onAnnounceResponse
                            t._onAnnounceResponse = function(data) {
                                var mi = data && data['min interval']
                                if (typeof mi === 'number' && mi > 0) minIntervalMs = clampInterval(mi * 1000)
                                return origOnAnnounce.apply(this, arguments)
                            }
                        }
                    })
                }
                client.on('peer', function(addr) { if (!closed) self.emit('peer', addr) })
                client.on('update', onUpdate)
                client.on('warning', onWarning)
                client.on('error', onWarning)
            }

            inFlight = true
            inFlightTimer = setTimeout(function() { inFlightTimer = null; onWarning() }, ANNOUNCE_TIMEOUT)
            if (inFlightTimer.unref) inFlightTimer.unref()
            self.numRequests = (self.numRequests || 0) + 1
            lastAnnounceAt = Date.now()
            if (!hasSucceeded) client.start()
            else client.update()
        })
    }

    this.run = function() {
        if (closed) return
        if (paused && pausedAt && Date.now() - pausedAt >= STARVE_RESET_AFTER) starveStep = 0
        paused = false
        // the swarm still wants peers: re-announce early if the starvation schedule allows it
        if (!inFlight && !resolving && Date.now() < nextAnnounceAt && Date.now() >= earlyAllowedAt()) {
            starveStep++
            nextAnnounceAt = Date.now()
            clearTimer()
        }
        maybeAnnounce()
    };

    // start over with the early re-announces, and don't sit out a backoff
    this.restart = function() {
        starveStep = 0
        if (!failures) return
        failures = 0
        nextAnnounceAt = 0
        clearTimer()
    };

    this.pause = function() {
        if (!paused) pausedAt = Date.now()
        paused = true
        clearTimer()
    };

    this.close = function() {
        closed = true
        paused = true
        clearInFlight()
        clearTimer()
        if (client) client.destroy()
    };
};
Tracker.prototype.__proto__ = EventEmitter.prototype;
module.exports = Tracker;