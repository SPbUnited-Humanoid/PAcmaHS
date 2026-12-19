/* Simulation-only adapter: keep RoboCup's original team protocol and limit
 * limited broadcast to the directly connected internal Docker subnet. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <unistd.h>
#include <net/if.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>

static pthread_once_t init = PTHREAD_ONCE_INIT;
static ssize_t (*real_sendto)(int, const void *, size_t, int,
                              const struct sockaddr *, socklen_t);
static unsigned team_port;
static pthread_mutex_t clock_lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t last_ns;

static void initialize(void) {
    real_sendto = dlsym(RTLD_NEXT, "sendto");
    const char *port = getenv("PACMAHS_SIM_TEAM_PORT");
    if (port && strcmp(port, "10066") == 0) team_port = 10066;
    if (port && strcmp(port, "10067") == 0) team_port = 10067;
}

ssize_t sendto(int fd, const void *buf, size_t len, int flags,
               const struct sockaddr *dest, socklen_t dest_len) {
    pthread_once(&init, initialize);
    if (!real_sendto) { errno = ENOSYS; return -1; }
    if (!team_port || !dest || dest_len != sizeof(struct sockaddr_in) ||
        dest->sa_family != AF_INET)
        return real_sendto(fd, buf, len, flags, dest, dest_len);
    struct sockaddr_in local;
    memcpy(&local, dest, sizeof(local));
    if (local.sin_addr.s_addr != htonl(INADDR_BROADCAST) ||
        ntohs(local.sin_port) != team_port)
        return real_sendto(fd, buf, len, flags, dest, dest_len);
    if (len > 512) { errno = EMSGSIZE; return -1; }
    struct ifreq iface = {0};
    strcpy(iface.ifr_name, "eth0");
    if (ioctl(fd, SIOCGIFBRDADDR, &iface) < 0) return -1;
    struct sockaddr_in broadcast;
    memcpy(&broadcast, &iface.ifr_broadaddr, sizeof(broadcast));
    if (broadcast.sin_family != AF_INET ||
        broadcast.sin_addr.s_addr == htonl(INADDR_ANY) ||
        broadcast.sin_addr.s_addr == htonl(INADDR_BROADCAST)) {
        errno = EADDRNOTAVAIL;
        return -1;
    }
    local.sin_addr = broadcast.sin_addr;
    /* The binary's sender sleeps on wall time. While MuJoCo is slow or
     * paused, preserve the two-packets/sec ceiling in model time. */
    uint64_t ns = 0;
    int clock = open("/tmp/pacmahs-team-clock", O_RDONLY | O_CLOEXEC);
    if (clock >= 0) {
        if (read(clock, &ns, sizeof(ns)) != sizeof(ns)) ns = 0;
        close(clock);
    }
    pthread_mutex_lock(&clock_lock);
    if (!ns || (last_ns && (ns < last_ns || ns - last_ns < UINT64_C(500000000)))) {
        pthread_mutex_unlock(&clock_lock);
        return (ssize_t)len;
    }
    ssize_t sent = real_sendto(fd, buf, len, flags, (const struct sockaddr *)&local,
                               sizeof(local));
    if (sent >= 0) last_ns = ns;
    pthread_mutex_unlock(&clock_lock);
    return sent;
}
