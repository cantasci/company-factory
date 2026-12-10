// SPK-INT3 container run — stand-in for an allowlisted external service (lives on the upstream network only).
import http from 'node:http';
http.createServer((_q, s) => s.end('UPSTREAM-OK')).listen(8080, '0.0.0.0', () => process.stdout.write('UPSTREAM READY\n'));
