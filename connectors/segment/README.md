# @puppi/adapter-segment

Source connector for the [Segment Public API](https://docs.segmentapis.com). It lists sources, destinations, warehouses, and tracking plans for one workspace.

`token` is a Public API token. The client sends `Authorization: Bearer`. Each workspace has its own token.

1. In the Segment app, open the workspace.
2. Open Settings, Access Management, Tokens.
3. Click +Create Token and choose a Public API token. A Config API token cannot call this API.
4. Store the token.

A US workspace is `https://api.segmentapis.com`. An EU workspace is `https://eu1.api.segmentapis.com`. `region` `us` (the default) selects the US host. `region` `eu` selects the EU host. Any other `region`, when `base_url` is omitted, throws `segment region must be us or eu` before a request. `base_url` replaces that host. A trailing `/` is removed.

`api_version` must be `74.1.0`, the pinned OpenAPI `info.version`. A binding that omits it uses `74.1.0`. Any other string throws `segment api_version "<value>" is not supported by this connector (74.1.0)` when the client is constructed. Requests do not send that version. The client sends `Accept: application/json`. The spec documents that body as the same shape as `application/vnd.segment.v1+json`.

The pinned spec is the document served at <https://docs.segmentapis.com> (`info.version` `74.1.0`, Redocly bundle `redocly-state-23f9f77c331b982d730c23441004f9c136f1b691.js`). This package keeps `GET /sources`, `GET /destinations`, `GET /warehouses`, and `GET /tracking-plans`.

`check()` calls `GET /sources?pagination.count=1`.

`sources()`, `destinations()`, `warehouses()`, and `trackingPlans()` walk those lists. The response is `{ data: { sources, pagination } }`, with `destinations`, `warehouses`, or `trackingPlans` in place of `sources`. The method yields the rows. `cursor` is `data.pagination.next`, sent back as `pagination.cursor`. The last page omits `next` or sets it to null and yields a null cursor. `limit` is `pagination.count`. Omit it and the client sends `200`, which is Segment's count when pagination is left off. The allowed range is 1 to 1000. A list call that sends a cursor still sends `count`, because `PaginationInput` requires it.

`trackingPlans({ type })` sends `type` (`ENGAGE`, `LIVE`, `PROPERTY_LIBRARY`, `RULE_LIBRARY`, or `TEMPLATE`). Omit `type` and Segment lists every type. The workspace needs Protocols enabled.

`writeKeys` on a source is empty when the token does not have the source admin permission.

Past the limit the API answers 429 and sends `Retry-After` (whole seconds). The client waits that out.

```json
{
  "segment": {
    "config": { "region": "eu" },
    "secret_refs": { "token": "segment_token" }
  }
}
```

Reference: <https://docs.segmentapis.com/#tag/Sources/operation/listSources>, <https://docs.segmentapis.com/#tag/Destinations/operation/listDestinations>, <https://docs.segmentapis.com/#tag/Warehouses/operation/listWarehouses>, <https://docs.segmentapis.com/#tag/Tracking-Plans/operation/listTrackingPlans>.
