const { promisify } = require('node:util');
const request = promisify(require('request'));

const DEFAULT_POLL_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647;

function requestOptions(config) {
    const options = {
        url: config.url,
        method: config.http_method || 'GET',
        timeout: 5_000,
        rejectUnauthorized: false,
    };
    if (config.username || config.password) {
        options.auth = {
            user: config.username || '',
            pass: config.password || '',
            sendImmediately: config.sendimmediately || false,
        };
    }
    return options;
}

function parseReading(body, includeHumidity) {
    const data = JSON.parse(body);
    const temperature = Number.parseFloat(data.temperature);
    if (!Number.isFinite(temperature)) {
        throw new Error('Invalid temperature');
    }

    if (!includeHumidity) {
        return { temperature };
    }

    const humidity = Number.parseFloat(data.humidity);
    if (!Number.isFinite(humidity) || humidity < 0 || humidity > 100) {
        throw new Error('Invalid humidity');
    }
    return { temperature, humidity };
}

class RedisHistory {
    constructor(config, log) {
        const { createClient, TimeSeriesEncoding, TimeSeriesDuplicatePolicies } = require('redis');

        this.key = config.redisKey;
        this.client = createClient({
            socket: {
                host: config.redisServer || 'localhost',
                port: config.redisPort || 6379,
                reconnectStrategy: false,
            },
            password: config.redisAuth || undefined,
        });
        this.client.on('error', error => {
            // Failed connections also reject connect(), which the caller logs.
            if (this.client.isOpen) {
                log('Redis error: %s', error.message);
            }
        });
        this.options = {
            RETENTION: 86_400_000,
            ENCODING: TimeSeriesEncoding.UNCOMPRESSED,
            ON_DUPLICATE: TimeSeriesDuplicatePolicies.BLOCK,
        };
    }

    async save(reading) {
        const timestamp = Date.now();
        if (!this.client.isOpen) {
            await this.client.connect();
        }

        // TS.ADD creates missing series. Queue both writes together for auto-pipelining.
        await Promise.all(Object.entries(reading).map(([name, value]) =>
            this.client.ts.add(`${this.key}_${name}`, timestamp, value, this.options)
        ));
    }

    async close() {
        if (this.client.isOpen) {
            await this.client.disconnect();
        }
    }
}

module.exports = function (homebridge) {
    const { Service, Characteristic } = homebridge.hap;

    class AdvancedHttpTemperatureHumidity {
        constructor(log, config) {
            this.log = log;
            this.lastReading = { temperature: 23, humidity: 50 };
            this.requestOptions = requestOptions(config);
            const interval = Number(config.pollInterval) * 1000;
            this.pollIntervalMs = interval >= 1 && interval <= MAX_TIMER_MS ? interval : DEFAULT_POLL_MS;

            const information = new Service.AccessoryInformation()
                .setCharacteristic(Characteristic.Manufacturer, config.manufacturer || 'HttpTemperatureHumidity')
                .setCharacteristic(Characteristic.Model, config.model || 'Default')
                .setCharacteristic(Characteristic.SerialNumber, config.serial || '18981898');

            this.services = [information];
            this.characteristics = {};
            this.addSensor('temperature', new Service.TemperatureSensor(config.name), Characteristic.CurrentTemperature);
            if (config.disableHumidity !== true) {
                this.addSensor('humidity', new Service.HumiditySensor(config.name), Characteristic.CurrentRelativeHumidity);
            }

            if (config.redisKey) {
                this.history = new RedisHistory(config, log);
            }
            homebridge.on('shutdown', () => this.shutdown());
        }

        addSensor(name, service, type) {
            const characteristic = service.getCharacteristic(type);
            characteristic.on('get', callback => {
                // Cache the promise so concurrent reads also share the first request.
                this.cachedReading ??= this.poll();
                this.cachedReading.then(reading => callback(null, reading[name]), callback);
            });
            this.characteristics[name] = characteristic;
            this.services.push(service);
        }

        async poll() {
            try {
                const { statusCode, body } = await request(this.requestOptions);
                if (this.stopped) {
                    return this.lastReading;
                }
                if (statusCode < 200 || statusCode >= 300) {
                    throw new Error(`HTTP ${statusCode}`);
                }

                const reading = parseReading(body, Boolean(this.characteristics.humidity));
                this.lastReading = reading;
                for (const [name, value] of Object.entries(reading)) {
                    const characteristic = this.characteristics[name];
                    if (characteristic.value !== value) {
                        characteristic.updateValue(value);
                    }
                }
                this.history?.save(reading).catch(error => this.log('Redis write failed: %s', error.message));
            } catch (error) {
                this.log('Sensor update failed: %s', error.message);
            }

            if (!this.stopped) {
                this.timer = setTimeout(() => {
                    this.cachedReading = this.poll();
                }, this.pollIntervalMs).unref();
            }
            return this.lastReading;
        }

        shutdown() {
            this.stopped = true;
            clearTimeout(this.timer);
            this.history?.close().catch(error => this.log('Redis disconnect failed: %s', error.message));
        }

        identify(callback) {
            this.log('Identify requested!');
            callback();
        }

        getServices() {
            return this.services;
        }
    }

    homebridge.registerAccessory(
        'homebridge-advanced-http-temperature-humidity',
        'AdvancedHttpTemperatureHumidity',
        AdvancedHttpTemperatureHumidity
    );
};
