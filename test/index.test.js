const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createServer } = require('node:http');
const { test } = require('node:test');
const register = require('..');

class Sensor extends EventEmitter {
    getCharacteristic() { return this; }
    updateValue(value) { this.value = value; }

    read() {
        return new Promise((resolve, reject) => {
            this.emit('get', (error, value) => error ? reject(error) : resolve(value));
        });
    }
}

async function setup(t, respond, config = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const requests = t.mock.fn(respond);
    const server = createServer(requests).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());

    const api = new EventEmitter();
    api.hap = {
        Service: {
            AccessoryInformation: class { setCharacteristic() { return this; } },
            TemperatureSensor: Sensor,
            HumiditySensor: Sensor,
        },
        Characteristic: {},
    };
    api.registerAccessory = (plugin, name, Accessory) => {
        api.accessory = new Accessory(t.mock.fn(), {
            url: `http://127.0.0.1:${server.address().port}/`,
            ...config,
        });
    };
    register(api);
    t.after(() => api.emit('shutdown'));

    const [, temperature, humidity] = api.accessory.getServices();
    return { api, temperature, humidity, calls: () => requests.mock.callCount() };
}

function mockRedis(t) {
    const client = new EventEmitter();
    client.connect = t.mock.fn(async () => { client.isOpen = true; });
    client.disconnect = t.mock.fn(async () => { client.isOpen = false; });
    client.ts = { add: t.mock.fn(async () => {}) };
    t.mock.method(require('redis'), 'createClient', () => client);
    return client;
}

test('humidity-first and concurrent reads share one request and one poll schedule', async t => {
    let value = 21;
    const { api, temperature, humidity, calls } = await setup(t, (req, res) => {
        res.end(JSON.stringify({ temperature: String(value++), humidity: 45 }));
    });

    assert.equal(calls(), 0);
    assert.deepEqual(await Promise.all([humidity.read(), temperature.read(), temperature.read()]), [45, 21, 21]);
    t.mock.timers.tick(59_999);
    assert.equal(await temperature.read(), 21);
    assert.equal(calls(), 1);

    t.mock.timers.tick(1);
    assert.deepEqual(await Promise.all([temperature.read(), humidity.read()]), [22, 45]);
    assert.equal(temperature.value, 22);
    assert.equal(calls(), 2);

    api.emit('shutdown');
    t.mock.timers.tick(60_000);
    assert.equal(await temperature.read(), 22);
    assert.equal(calls(), 2);
});

test('a slow request stays shared across polling intervals', async t => {
    let accept;
    const started = new Promise(resolve => { accept = resolve; });
    const { temperature, humidity, calls } = await setup(t, (req, res) => {
        accept(res);
    }, { pollInterval: 1 });

    const first = temperature.read();
    const response = await started;
    t.mock.timers.tick(2_000);
    const second = humidity.read();
    response.end('{"temperature":19,"humidity":40}');
    assert.deepEqual(await Promise.all([first, second]), [19, 40]);
    assert.equal(calls(), 1);
});

test('invalid responses keep the previous reading and polling recovers', async t => {
    const replies = [
        [503, '{"temperature":12,"humidity":34}'],
        [200, '{"temperature":0,"humidity":60}'],
        [200, 'not JSON'],
        [200, '{"temperature":12,"humidity":101}'],
        [200, '{"temperature":null,"humidity":40}'],
        [200, '{"temperature":25,"humidity":0}'],
    ];
    const redis = mockRedis(t);
    const { temperature, humidity, calls } = await setup(t, (req, res) => {
        const [status, body] = replies.shift();
        res.writeHead(status).end(body);
    }, { pollInterval: 10, redisKey: 'desk' });

    assert.deepEqual(await Promise.all([temperature.read(), humidity.read()]), [23, 50]);
    for (const expected of [[0, 60], [0, 60], [0, 60], [0, 60], [25, 0]]) {
        t.mock.timers.tick(10_000);
        assert.deepEqual(await Promise.all([temperature.read(), humidity.read()]), expected);
    }
    assert.equal(calls(), 6);
    assert.equal(redis.connect.mock.callCount(), 1);
    const writes = redis.ts.add.mock.calls.map(call => call.arguments);
    assert.deepEqual(writes.map(([key, , value]) => [key, value]), [
        ['desk_temperature', 0], ['desk_humidity', 60],
        ['desk_temperature', 25], ['desk_humidity', 0],
    ]);
    assert.equal(writes[0][1], writes[1][1]);
    assert.equal(writes[0][3].RETENTION, 86_400_000);
});

test('temperature-only mode reuses Redis and records one sample per poll even when unchanged', async t => {
    const redis = mockRedis(t);
    const { api, temperature, humidity, calls } = await setup(t, (req, res) => {
        res.end('{"temperature":18.5}');
    }, { disableHumidity: true, redisKey: 'room', pollInterval: 30 });

    assert.equal(humidity, undefined);
    assert.equal(await temperature.read(), 18.5);
    assert.equal(await temperature.read(), 18.5);
    t.mock.timers.tick(30_000);
    assert.equal(await temperature.read(), 18.5);
    assert.equal(calls(), 2);
    assert.equal(redis.connect.mock.callCount(), 1);
    assert.deepEqual(redis.ts.add.mock.calls.map(call => call.arguments[0]), [
        'room_temperature', 'room_temperature',
    ]);
    api.emit('shutdown');
    assert.equal(redis.disconnect.mock.callCount(), 1);
});

test('a Redis connection failure does not prevent sensor reads or the next save', async t => {
    const redis = mockRedis(t);
    redis.connect.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
    const { temperature, humidity } = await setup(t, (req, res) => {
        res.end('{"temperature":20,"humidity":44}');
    }, { redisKey: 'room' });

    assert.equal(await temperature.read(), 20);
    assert.equal(redis.ts.add.mock.callCount(), 0);
    t.mock.timers.tick(60_000);
    assert.equal(await humidity.read(), 44);
    assert.equal(redis.connect.mock.callCount(), 2);
    assert.equal(redis.ts.add.mock.callCount(), 2);
});
