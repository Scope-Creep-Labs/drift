# Edge Sensor Telemetry & Events — Technical Specification

**Status:** Proposed — not implemented (as of v0.1.76, 2026-12-04)

---

## Summary

Sensor data enters Drift through the reporter stack that already runs on every device. There is no separate MQTT path to the cloud. One reporter revision adds two opt-in mechanisms, after which a new sensor type is just a new Drift app:

* **Metrics** (readings): an app exposes `/metrics` and is scraped by the device's vmagent, or pushes timestamped readings into vmagent locally. Data lands in VictoriaMetrics and is queried with PromQL.
* **Events** (discrete occurrences with context): an app prints one JSON line per event to stdout. Vector forwards it to VictoriaLogs, where it is queried with LogsQL. A matching counter metric carries alerting.

Apps opt in with Docker labels (`drift.scrape`, `drift.events`). Device identity (`host`, `group_id`) is stamped by the reporter, so apps never set it. The control plane needs no changes: ingest goes through the existing vmauth credential and its disk buffer.

```mermaid
flowchart LR
  subgraph Device
    subgraph net["drift-telemetry network"]
      app["sensor app<br/>labels: drift.scrape, drift.events"]
      vmagent["vmagent<br/>scrape and push<br/>500MB disk buffer"]
    end
    vector["Vector<br/>parses JSON events<br/>adds host and app"]
  end
  subgraph CP["Control plane (via vmauth, one credential)"]
    vm["VictoriaMetrics<br/>PromQL · Grafana · vmalert"]
    vl["VictoriaLogs<br/>LogsQL · query_logs"]
  end
  app -- "scrape, push" --> vmagent
  app -- "JSON on stdout" --> vector
  vmagent -- "remote-write" --> vm
  vector -- "jsonline" --> vl
```

---

## Current state

The reporter is a seeded default app (`drift-agent/default-apps/reporter/`) deployed to every device. It already handles device identity, authentication and offline buffering, but it cannot pick up a new app's metrics or events.

| Component | Today | Gap for sensor data |
| --- | --- | --- |
| vmagent (`prometheus.yml`) | Fixed `static_configs` list: cadvisor, node, vector, process, vmagent; 60s interval. Remote-writes to `{CP}/vm/api/v1/write` with a 500MB disk buffer. Adds `host` and `group_id` external labels. | A new app is never scraped unless the reporter itself is edited, which couples every sensor app to reporter revisions. No local push endpoint is reachable by apps. |
| Vector (`vector.yaml`) | Tails all container logs. Classifies lines by regex into error, warning or info. Forwards only `error` lines to `{CP}/vl/insert/jsonline`, stamped with `host` and `group_id`. | A JSON event line is counted in `container_log_lines_total`, then dropped. Lines are not parsed, so event fields are not searchable. |
| Control plane | vmauth routes `/insert/*` to VictoriaLogs and everything else to VictoriaMetrics, using one `reporter` credential. The agent queries both (`query_range`, `query_logs`). | None. |

---

## Goals and non-goals

### Goals

1. A sensor app gets its metrics and events into Drift by adding labels to its compose file, with no reporter edit per app.
2. Readings keep the sensor's own timestamps when the app has them.
3. Events are stored with searchable fields and can drive alerts.
4. Data survives device-to-cloud outages, using the existing vmagent disk buffer.
5. Everything is queryable from the Drift prompt, Grafana and vmalert, with no new query language beyond LogsQL for events.
6. Existing devices and apps keep working unchanged until the new reporter revision is deployed.

### Non-goals

* An MQTT broker or any MQTT endpoint on the control plane. (Constrained sensors that only speak MQTT talk to a broker + bridge running as an edge app, which feeds the paths below.)
* Sensor drivers. Reading the hardware is the app's job.
* Per-app ingest credentials or tenancy changes in vmauth.
* Downsampling or long-term retention policy for sensor data.
* Forwarding non-error logs from apps that have not opted in.
* A control path back to the app (commands, parameter changes). Parameters already flow as desired state through app revisions; on-demand commands are a separate design.

---

## Data model and app contract

Each piece of sensor data is either a reading (a number that varies over time) or an event (something that happened, with context). They go to different stores because they are queried differently.

| Kind | Examples | Path | Store | Query |
| --- | --- | --- | --- | --- |
| Regular reading | temperature every 10s | app `/metrics`, scraped by vmagent | VictoriaMetrics | PromQL |
| Irregular or timestamped reading | on-change pressure, buffered serial bursts | app pushes to local vmagent | VictoriaMetrics | PromQL |
| Event | door opened, fault code E42, calibration done | JSON line on stdout, forwarded by Vector | VictoriaLogs | LogsQL |
| Event count | door opens per sensor | counter `sensor_events_total` on the metrics path | VictoriaMetrics | PromQL, vmalert |

### Opt-in labels

Apps declare these Docker labels on the service in their compose file. Apps without them behave exactly as today.

| Label | Required | Default | Meaning |
| --- | --- | --- | --- |
| `drift.scrape` | yes, to be scraped | absent | `"true"` makes vmagent scrape this container. |
| `drift.scrape.port` | yes, with `drift.scrape` | none | Container port serving metrics. |
| `drift.scrape.path` | no | `/metrics` | Metrics path. |
| `drift.scrape.interval` | no | `60s` | Scrape interval, e.g. `10s`. |
| `drift.events` | yes, for events | absent | `"true"` makes Vector forward this container's JSON event lines. |

The app must also join the `drift-telemetry` Docker network (declared `external: true`), so vmagent can reach it and it can reach vmagent.

### Event line format

One JSON object per line on stdout. Lines that are not valid JSON, or have no `event` field, are handled like any other log line.

```json
{"event":"door_open","sensor_id":"d1","location":"cabinet","timestamp":"2026-12-04T18:02:11.204Z"}
```

* `event` (required): snake_case event name.
* `timestamp` (optional): RFC 3339. When absent, Vector's receive time is used.
* Any other fields are stored and searchable. Keep them flat and small.

### Naming rules

* Metric names say what is measured, with the unit: `sensor_temperature_celsius`, `sensor_humidity_percent`. Never one generic `sensor_value{type=...}`.
* Labels identify the sensor: `sensor_id`, `location`, `kind`. They are stable and low-cardinality. Values, timestamps and reading IDs never go in labels.
* Apps never set `host`, `group_id` or `app`. The reporter adds them.
* Stay well under 30 labels per series, VictoriaMetrics' per-series cap.

---

## Reporter and edge-agent changes

All changes ship as one new reporter revision plus a small edge-agent script change. Config below is a sketch to be confirmed in testing, not final syntax.

### 1. Shared network (edge agent)

`edge-agent/drift-deploy-agent.sh` creates the `drift-telemetry` bridge network idempotently at startup and before each reconcile (`docker network inspect drift-telemetry || docker network create drift-telemetry`). Apps and the reporter both declare it `external: true`, so deploy order does not matter. Bump `AGENT_VERSION`; devices pick up the script on their next check-in.

### 2. vmagent discovery

The vmagent service mounts `/var/run/docker.sock` read-only, joins `drift-telemetry`, and gains a Docker service-discovery job:

```yaml
- job_name: drift-apps
  docker_sd_configs:
    - host: unix:///var/run/docker.sock
      filters:
        - name: label
          values: ["drift.scrape=true"]
  relabel_configs:
    - source_labels: [__meta_docker_network_name]
      regex: drift-telemetry
      action: keep
    - source_labels: [__meta_docker_network_ip, __meta_docker_container_label_drift_scrape_port]
      regex: (.+);(.+)
      target_label: __address__
      replacement: $1:$2
    - source_labels: [__meta_docker_container_label_drift_scrape_path]
      regex: (.+)
      target_label: __metrics_path__
    - source_labels: [__meta_docker_container_label_drift_scrape_interval]
      regex: (.+)
      target_label: __scrape_interval__
    - source_labels: [__meta_docker_container_label_com_docker_compose_project]
      target_label: app
    - source_labels: [__meta_docker_container_label_com_docker_compose_service]
      target_label: service
```

The edge agent runs every app as compose project `-p <app>`, so `app` is the Drift app name.

### 3. Local push endpoint

Apps on `drift-telemetry` push to vmagent at `http://vmagent:8429`:

* `/api/v1/import/prometheus?extra_label=app=${DRIFT_APP}`: Prometheus text with per-sample timestamps.
* `/write?extra_label=app=${DRIFT_APP}`: Influx line protocol.

`DRIFT_APP` is already exported into every compose run by the edge agent. Device identity moves from `prometheus.yml` `external_labels` to `-remoteWrite.label=host=${DRIFT_DEVICE_NAME}` and `-remoteWrite.label=group_id=${DRIFT_GROUP_ID}`, so pushed and scraped data are labelled identically. Pushed data shares the existing 500MB disk buffer.

### 4. Vector event forwarding

A new transform reads containers labelled `drift.events=true`, parses each JSON line, and routes valid events to a new VictoriaLogs sink:

```yaml
events:
  type: remap
  inputs: [docker]
  drop_on_abort: true
  source: |
    if .label."drift.events" != "true" { abort }
    app = .label."com.docker.compose.project"
    recv = .timestamp
    parsed, err = parse_json(string!(.message))
    if err != null || !is_object(parsed) || !exists(parsed.event) { abort }
    ts = recv
    if exists(parsed.timestamp) { ts = parse_timestamp(string!(parsed.timestamp), "%+") ?? recv }
    . = merge(object!(parsed), {"timestamp": ts, "message": parsed.event, "app": app, "host": "${DRIFT_DEVICE_NAME}", "group_id": "${DRIFT_GROUP_ID}"})
```

The new sink posts to `{CP}/vl/insert/jsonline` with `_stream_fields=host,app`, `_msg_field=message` and `_time_field=timestamp`, using the existing reporter credential. The existing `errors_only` filter excludes lines routed as events, so an event whose fields contain the word "error" is not sent twice. Non-event lines keep today's behaviour.

---

## Querying and alerting

Operators ask in plain language ("outlet temperature on pump-07, last 6 hours"). The agent resolves this with its existing tools: `list_metrics` and `query_range` for readings, `query_logs` for events. No new agent tools are needed. Descriptive metric and label names make it reliable.

Readings (PromQL):

```promql
# one sensor on one device
sensor_temperature_celsius{host="pump-07", sensor_id="t2"}

# latest value of a sparse, on-change series (outside the 5m lookback)
last_over_time(sensor_pressure_kpa{host="pump-07"}[1h])

# hottest 5 devices in a group
topk(5, sensor_temperature_celsius{group_id="client-z", location="outlet"})

# sensor went silent
absent_over_time(sensor_temperature_celsius{host="pump-07", sensor_id="t2"}[5m])
```

Events (LogsQL):

```
host:pump-07 app:sensor-reader event:door_open _time:24h
host:pump-07 event:door_open _time:24h | stats count()
event:fault fault_code:E42 _time:7d | stats by (host) count()
```

Alerting stays PromQL-based, using the event counter. vmalert and Drift's alert tools do not evaluate LogsQL:

```promql
# more than 3 door opens in 10 minutes
increase(sensor_events_total{event="door_open"}[10m]) > 3
```

The app increments `sensor_events_total{event, sensor_id}` for every event it prints. The log record holds the detail; the counter drives alerts and rates.

---

## Example sensor app

A minimal `sensor-reader` app, deployed like any other Drift app (group or tags). It serves readings on `/metrics`, prints events as JSON lines, and counts them.

`compose.yml`:

```yaml
services:
  reader:
    image: ghcr.io/example/sensor-reader:1.0.0
    restart: unless-stopped
    devices:
      - /dev/ttyUSB0:/dev/ttyUSB0
    labels:
      drift.scrape: "true"
      drift.scrape.port: "9100"
      drift.scrape.interval: "10s"
      drift.events: "true"
    networks: [drift-telemetry]

networks:
  drift-telemetry:
    external: true
```

`reader.py` (core loop):

```python
import json, sys, time
from datetime import datetime, timezone
from prometheus_client import Counter, Gauge, start_http_server

TEMP = Gauge("sensor_temperature_celsius", "Temperature", ["sensor_id", "location"])
EVENTS = Counter("sensor_events_total", "Sensor events", ["event", "sensor_id"])

def emit(event, sensor_id, **fields):
    EVENTS.labels(event=event, sensor_id=sensor_id).inc()
    print(json.dumps({"event": event, "sensor_id": sensor_id,
                      "timestamp": datetime.now(timezone.utc).isoformat(), **fields}),
          flush=True)

start_http_server(9100)
while True:
    t_in, t_out, door = read_hardware()  # app-specific
    TEMP.labels(sensor_id="t1", location="inlet").set(t_in)
    TEMP.labels(sensor_id="t2", location="outlet").set(t_out)
    if door.just_opened:
        emit("door_open", "d1", location="cabinet")
    time.sleep(1)
```

`flush=True` matters: buffered stdout delays events until the buffer fills.

---

## Rollout, compatibility, security and testing

### Rollout

1. Ship the edge-agent network change in a control-plane release (bump `AGENT_VERSION`). Devices self-update within one check-in.
2. Ship the reporter changes in the same release. The seeder creates a new `reporter` app revision.
3. Deploy the new reporter revision to a canary tag first, then to all groups. Devices stay on the old reporter until it is deployed to them.
4. Deploy `sensor-reader` only to devices already on the new reporter. On an old reporter its metrics are not scraped and its events are dropped, but nothing breaks.

### Compatibility

* Apps without `drift.*` labels see no change. Error-log forwarding is unchanged.
* Moving `host` and `group_id` from `external_labels` to `-remoteWrite.label` must produce the same label set. Verify existing dashboards and alert rules return the same series before and after.
* The `drift-telemetry` network is additive. Apps not on it are unaffected.

### Security

* vmagent gains read-only access to the Docker socket. Vector and cAdvisor already have it. It is still root-equivalent on the host if vmagent is compromised; treat the reporter image pins as part of the trust boundary.
* Any container on `drift-telemetry` can push metrics as its device, using the device's ingest path. `extra_label=app=` is set by the app, so it is a convention, not an authenticated identity.
* Events and metric labels must not carry secrets or personal data. They land in shared stores readable by every Drift user with access to the device's group.
* No new inbound ports. vmagent's push endpoint is reachable only on the device-local Docker network.

### Testing

* Unit: render the reporter `prometheus.yml` and `vector.yaml`; validate with `vmagent -dryRun` and `vector validate`.
* Device test on one canary: deploy reporter plus `sensor-reader`, then confirm:
  * `up{app="sensor-reader"}` is 1, with `host`, `group_id`, `app` and `service` labels, scraped every 10s.
  * A pushed sample with a past timestamp lands at that timestamp, labelled `app` and `host`.
  * A `door_open` line is searchable by `event`, `sensor_id` and `app` in VictoriaLogs, with the app's timestamp.
  * An event line containing the word "error" appears once, as an event.
  * Non-JSON stdout from the app is not forwarded unless it is an error line.
  * Each container yields exactly one scrape target, even if it exposes several ports.
* Offline test: cut the device's uplink for 10 minutes; confirm readings and events from that window arrive after reconnect.

---

## Open questions

* **Event buffering:** Vector's HTTP sink buffers in memory by default, so events can be lost during a long outage or a Vector restart. Goal 4 needs a disk buffer on the events sink (`buffer: {type: disk, max_size: …}`). What size per device, given small edge disks?
* **Event volume limits:** should Vector rate-limit events per app (`throttle` transform) so one chatty app cannot flood VictoriaLogs?
* **Event retention:** VictoriaLogs retention is set for error logs. Do sensor events need a longer or separate retention?
* **Alerting on events directly:** vmalert can evaluate LogsQL rules against VictoriaLogs. Is the counter-only approach enough, or should Drift's alert tools grow LogsQL support later?
* **Push identity:** is the app-set `app` label on pushed data acceptable, or should vmagent derive it (for example one push port per app)?
