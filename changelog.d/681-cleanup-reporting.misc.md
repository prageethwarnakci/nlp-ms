## Integration test cleanup reports what it could not remove

The integration runner's cleanup after a passing run logged the Kind cluster and the Docker test images as removed whether or not `kind delete` and `docker rmi` worked. It now logs a warning for a cluster it could not delete, a list of clusters it could not read or an image it could not remove, does not log the closing "resources cleaned up" line then, and still exits 0 (the tests passed). `teardown-cluster.sh` already reported a failed delete and a failed `docker rmi`.

Both the runner's cleanup and `teardown-cluster.sh` now also remove a kubeconfig that is a symbolic link leading nowhere (the check was `-f`, which follows links). A link to an existing file is removed as a link and the file stays; a directory at that path is left alone, as before. See GitHub issue #681.
