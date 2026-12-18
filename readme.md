# Homebridge Advanced Http Temperature Humidity

## Installation

Use Node.js 20 or later.

1. Install homebridge using: npm install -g homebridge
2. Install homebridge-advanced-http-temperature-humidity using: npm install -g git+https://github.com/hanulis/homebridge-advanced-http-temperature-humidity.git
3. Update your configuration file. See [Example Config](#example-config) for a sample.

## Configuration

### Parameters
| parameter       | description                                                | default                 | required |
|-----------------|------------------------------------------------------------|-------------------------|----------|
| url             | The url to fetch temperature (and humidity)                | /                       | true     |
| http_method     | The http method                                            | GET                     | false    |
| sendimmediately | see https://github.com/request/request#http-authentication | false                   | false    |
| username        | Username for http-authentication                           | /                       | false    |
| password        | Password for http-authentication                           | /                       | false    |
| name            | Name of the homekit accessory                              | /                       | true     |
| manufacturer    | Name of the manufacturer of the accessory                  | HttpTemperatureHumidity | false    |
| model           | Name of the model of the accessory                         | Default                 | false    |
| serial          | Serial of the accessory                                    | 18981898                | false    |
| disableHumidity | Should humidity be disabled?                               | false                   | false    |
| pollInterval    | Seconds to wait after each request before polling again    | 60                      | false    |
| redisKey        | Key prefix for optional RedisTimeSeries history            | /                       | false    |
| redisServer     | Redis host                                                 | localhost               | false    |
| redisPort       | Redis port                                                 | 6379                    | false    |
| redisAuth       | Redis password                                             | /                       | false    |

The first read of either sensor starts polling. Both sensors share the same
request and cached result for each accessory. HomeKit reads do not reset the
polling timer. If a request fails or the response is invalid, the accessory
keeps the previous reading and retries at the next poll. Before the first
successful request, the fallback values are 23 °C and 50% humidity.

With `redisKey` configured, each successful poll writes a sample to
`<redisKey>_temperature` and, when enabled, `<redisKey>_humidity`. New series
retain 24 hours of data. Reading cached values does not add samples.

### Example Config

```json
{
  "bridge": {
    "name": "Homebridge",
    "username": "CD:22:3D:E3:CE:30",
    "port": 51826,
    "pin": "031-45-156"
  },

  "description": "Example",

  "platforms": [],

  "accessories": [
    {
      "accessory": "AdvancedHttpTemperatureHumidity",
      "name": "Temperature and Humidity",
      "url": "http://192.168.178.210/temp/status",
      "pollInterval": 120
    }
  ]
}
```

## Response

Return a numeric temperature and a humidity from 0 to 100. You can omit
`humidity` when `disableHumidity` is `true`.

```json
{
    "temperature": 25.8,
    "humidity": 38
}
```
