Evaporate
=========

[![Tests](https://github.com/AndrewHYi/EvaporateJS/actions/workflows/test.yml/badge.svg?branch=fargate-presigned)](https://github.com/AndrewHYi/EvaporateJS/actions/workflows/test.yml)

This fork of EvaporateJS 2.1.4 adds `multipartEndpoint` for servers that issue a separate presigned URL for each S3 part. The package ships the patched `evaporate.js` with zero runtime dependencies. Its default configuration continues to use the upstream signer. [Upstream 2.1.4](https://github.com/TTLabs/EvaporateJS/tree/2.1.4)

## Install the fork

Replace `FULL_COMMIT_SHA` with the full SHA of a reviewed fork commit containing `multipartEndpoint`. The installed package is named `evaporate`.

```sh
npm install 'git+https://github.com/AndrewHYi/EvaporateJS.git#FULL_COMMIT_SHA'
```

Import `evaporate` in your bundle or load the installed `evaporate.js` directly as a browser script. The script exposes `window.Evaporate`.

## Upload with presigned URLs

**Migrating from a signature-only endpoint requires a backend change.** Installing this fork keeps the upstream signer by default. To enable `multipartEndpoint`, make two changes to your application backend.

1. Update your application's signing service to return a complete presigned S3 URL for each requested part. The server that handles the request supplies both the key ID and the signature. The browser sends the file bytes directly to that URL, including any required checksum header.
2. Implement `/start`, `/complete` and `/abort` alongside `/sign`. This fork also delegates those S3 calls to the server. Point `multipartEndpoint` at the base path for all four routes. [Request and response formats](#implement-the-endpoint)

```javascript
const Evaporate = require('evaporate');

async function upload(file, cancelButton, progressBar) {
  const uploader = await Evaporate.create({
    multipartEndpoint: '/api/uploads',
    partSize: 6 * 1024 * 1024,
    maxConcurrentParts: 5,
    logging: false
  });

  let id;
  const cancel = () => uploader.cancel(id);
  try {
    return await uploader.add({
      name: file.name,
      file,
      started(fileId) {
        id = fileId;
        cancelButton.addEventListener('click', cancel);
      },
      progress(fraction) { progressBar.value = fraction; }
    });
  } finally {
    cancelButton.removeEventListener('click', cancel);
  }
}
```

`add()` resolves to the server-assigned object key. The optional `complete(xhr, key, stats)` callback receives the native XHR from the completion POST. Set the progress element's maximum to 1.

### Implement the endpoint

The browser sends same-origin JSON POSTs under `multipartEndpoint`. The server authenticates each request, selects the bucket and key, and signs the data-plane PUTs. Each file has a stable `requestId` across its lifecycle.

| Path | JSON request fields | Successful JSON response |
| --- | --- | --- |
| `/start` | `requestId`, original `name`, file `size`, `partSize` | `{ "uploadId": "...", "key": "..." }` |
| `/sign` | `requestId`, `uploadId`, `key`, `partNumbers: [1]` | `{ "urls": [{ "partNumber": 1, "url": "...", "checksumSHA256": "..." }] }` |
| `/complete` | `requestId`, `uploadId`, `key`, ordered `parts` each containing `partNumber` and `etag` | `{ "key": "..." }` |
| `/abort` | `requestId`, `uploadId`, `key` (or `requestId` and `name` while start is unacknowledged) | `{}` |

Each sign request asks for one part. The browser sends its binary slice to the exact URL with native XHR. A descriptor can include a base64 `checksumSHA256` that the browser copies to the `x-amz-checksum-sha256` header. The bucket's CORS policy must permit the app origin, the PUT method, and that header when used. Expose `ETag` so the client can retain its quoting in the completion manifest.

Bind each request ID and assigned key to the authenticated caller. Make start, complete, and abort idempotent so an interrupted response can be reconciled. Abort must also handle a cancellation that arrives before start. A refreshed part URL can carry a fresh checksum. Keep presigned URLs out of logs.

Presigned mode supports starting a file, reporting progress, completing it and cancelling it within the current browser session. Reloading the page or restarting the browser loses the client's upload state. Resuming after a restart would require an endpoint that lists uploaded parts. The pause, resume and object-reuse features documented below describe the upstream signer mode.

## Development

With Node 22, run the upstream AVA suite and the Chromium transport tests from a fresh checkout.

```sh
npm ci --ignore-scripts
npx playwright install chromium
npm test
```

`npm run test:upstream` runs the unchanged upstream tests. `npm run test:presigned` exercises the browser library against local HTTP servers with native XHR. The test servers simulate the application and S3 responses.

## Upstream file upload API for AWS S3

Evaporate is a javascript library for uploading files from a browser to
AWS S3, using parallel S3's multipart uploads with MD5 checksum support
and control over pausing / resuming the upload.

Major features include:

- Configurable number of parallel uploads for each part (`maxConcurrentParts`)
- Configurable MD5 Checksum calculations and handling for each uploaded
  part (`computeContentMd5`)
- AWS Signature Version 2 and 4 (`awsSignatureVersion`)
- S3 Transfer Acceleration (`s3Acceleration`)
- Robust recovery when uploading huge files. Only parts that
  have not been fully uploaded again. (`s3FileCacheHoursAgo`, `allowS3ExistenceOptimization`)
- Ability to pause and resume downloads at will
- Pluggable signing methods to support AWS Lambda, async functions and more.

New Features in v2.0:
- Parallel file uploads while respecting `maxConcurrentParts`.
- If Evaporate reuses an interrupted upload or avoids uploading a file that is already available on S3, the new
  callback `nameChanged` will be invoked with the previous object name at the earliest moment. This indicates
  that requested object name was not used.
- Pause, Resume, Cancel now can act on all in-progress file uploads
- Pluggable signing methods with `customAuthMethod`. AWS Lambda functions must be implemented through this option.
- Signing methods can respond to 401 and 403 response statuses and not trigger the automatic retry feature.
- The `progress()` and `complete()` callbacks now provide upload stats like transfer rate and time remaining.
- Reduced memory footprint when calculating MD5 digests.

New Features in v2.0.5:
- Support for Node.js FileSystem (fs) ReadbleStreams. This means you can use Electron to upload a file directly from
  the file system's native File picker and avoid the usual browser restrictions.

To migrate to v2.0, [follow these instructions](https://github.com/TTLabs/EvaporateJS/wiki/Migrating-from-v1-to-v2).

## Install upstream 2.1.4 from npm

The original upstream package is available separately on the npm registry.

```bash
npm install evaporate@2.1.4
```

Otherwise, include it in your HTML:

```html
<script language="javascript" type="text/javascript" src="../evaporate.js"></script>
```

## Upstream signer example

```javascript
require('crypto');

var config = {
     signerUrl: <SIGNER_URL>,
     aws_key: <AWS_KEY>,
     bucket: <AWS_BUCKET>,
     cloudfront: true,
     computeContentMd5: true,
     cryptoMd5Method: function (data) { return crypto.createHash('md5').update(data).digest('base64'); }
};

return Evaporate.create(config)
    .then(function (evaporate) {

      var file = new File([""], "file_object_to_upload"),
          addConfig = {
            name: file.name,
            file: file,
            progress: function (progressValue) { console.log('Progress', progressValue); },
            complete: function (_xhr, awsKey) { console.log('Complete!'); },
          },
          overrides = {
            bucket: AWS_BUCKET // Shows that the bucket can be changed per
          };
      evaporate.add(addConfig, overrides)
          .then(function (awsObjectKey) {
                console.log('File successfully uploaded to:', awsObjectKey);
              },
              function (reason) {
                console.log('File did not upload sucessfully:', reason);
              });
    });
```

See more examples on [wiki](https://github.com/TTLabs/EvaporateJS/wiki/Examples).


## Upstream API documentation

- [#create()](https://github.com/TTLabs/EvaporateJS/wiki/Evaporate.create())
- [#add()](https://github.com/TTLabs/EvaporateJS/wiki/Evaporate.prototype.add())
- [#cancel()](https://github.com/TTLabs/EvaporateJS/wiki/Evaporate.prototype.cancel())
- [#pause()](https://github.com/TTLabs/EvaporateJS/wiki/Evaporate.prototype.pause())
- [#resume()](https://github.com/TTLabs/EvaporateJS/wiki/Evaporate.prototype.resume())
- [#supported](https://github.com/TTLabs/EvaporateJS/wiki/Evaporate.prototype.supported)

Check out [Browser Compatibility](https://github.com/TTLabs/EvaporateJS/wiki/Browser-Compatibility) and [Important Usage Notes](https://github.com/TTLabs/EvaporateJS/wiki/Important-Usage-Notes) for usage details.

## Authors

  - Bobby Wallace ([bikeath1337](http://github.com/bikeath1337))
  - Tom Saffell ([tomsaffell](http://github.com/tomsaffell))

## License

EvaporateJS is licensed under the BSD 3-Clause License
http://opensource.org/licenses/BSD-3-Clause
