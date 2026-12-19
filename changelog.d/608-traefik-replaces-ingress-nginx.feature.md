## Traefik replaces the retired ingress-nginx controller in the repository's clusters

`kubernetes/ingress-nginx` is archived and gets no more security fixes. `./nlp.nu setup`, the integration tests and the test-image workflow now install **Traefik** (chart 43.3.1) with its ingress-nginx provider, through `scripts/install-traefik.sh`. The product chart is unchanged: `ingress.className: nginx` and its `nginx.ingress.kubernetes.io/*` annotations stay, and Traefik reads them.

**What you may need to do:**

- **An existing dev cluster keeps working.** To switch it, delete ingress-nginx and run `./nlp.nu apply ingress nginx --provider kind` (see `docs/dev/dev-environment.md`). Do not recreate the cluster: that loses its knowledge base and audit data.
- **If you run ingress-nginx in your own cluster,** your install behaves as before, but the controller is retired and the repository no longer tests against it.
- **If you move to Traefik,** the edge no longer refuses a body over the server's cap (the server still answers 413), Traefik's request read timeout (60 s by default) needs raising for large ingests, and its connect timeout (60 s with 3 tries) needs lowering so a request cannot hang for 180 s while a pod is replaced, and its 2 s configuration throttle needs shortening so a rollout does not answer 504. See the ingress controller section of the deployment guide.

**Server logs and traces:** a request path that holds a literal `@` is now recorded as `<unparseable>`, because an ingress may forward user info (`//user:secret@host/path`) as path text.
