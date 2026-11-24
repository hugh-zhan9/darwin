#include <mach-o/dyld.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// Resolve the real executable, including when invoked through ~/.local/bin/darwin.
int main(int argc, char **argv) {
  char path[PATH_MAX], actual[PATH_MAX], node[PATH_MAX], entry[PATH_MAX], desktop[PATH_MAX];
  uint32_t size = sizeof(path);
  if (_NSGetExecutablePath(path, &size) || !realpath(path, actual)) { perror("Darwin launcher"); return 1; }
  char *slash = strrchr(actual, '/');
  if (!slash) return 1;
  int app_entry = argv[0] && strcmp(argv[0], actual) == 0;
  *slash = '\0';
  if (snprintf(node, sizeof(node), "%s/../Resources/runtime/node", actual) >= (int)sizeof(node) ||
      snprintf(entry, sizeof(entry), "%s/../Resources/app/bin/darwin.mjs", actual) >= (int)sizeof(entry)) return 1;
  // SDK subprocesses that invoke `node` must use the bundled runtime as well.
  const char *oldpath = getenv("PATH");
  char *environment = NULL;
  if (asprintf(&environment, "%s/../Resources/runtime:%s", actual, oldpath ? oldpath : "/usr/bin:/bin:/usr/sbin:/sbin") < 0) return 1;
  setenv("PATH", environment, 1);
  free(environment);
  // Finder names the app executable directly, while the command alias in
  // a terminal (or pipeline) should keep CLI semantics.
  if (argc == 1 && app_entry && !isatty(STDIN_FILENO) && !isatty(STDOUT_FILENO)) {
    if (snprintf(desktop, sizeof(desktop), "%s/darwin-desktop", actual) >= (int)sizeof(desktop)) return 1;
    char *gui[] = {desktop, NULL}; execv(desktop, gui); perror("Darwin desktop"); return 1;
  }
  char **args = calloc((size_t)argc + 3, sizeof(char *));
  if (!args) return 1;
  args[0] = node;
  args[1] = entry;
  for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
  execv(node, args);
  perror("Darwin bundled runtime");
  free(args);
  return 1;
}
