#pragma once

#include <algorithm>
#include <chrono>
#include <stdexcept>

class SimTiming {
    using Clock = std::chrono::steady_clock;
    Clock::time_point window_ = Clock::now();
    int phase_ = 0, ticks_ = 0, frames_ = 0;
    int camera_fps_ = 5, speed_ = 100;
    double fps_ = 0, factor_ = 0;
    bool measured_ = false, limited_ = false;
public:
    void set(int fps, int speed, Clock::time_point now = Clock::now()) {
        if (!(fps == 5 || fps == 10 || fps == 15 || fps == 20 || fps == 25 || fps == 30) ||
            !(speed == 25 || speed == 50 || speed == 100 || speed == 150 || speed == 200))
            throw std::invalid_argument("Unsupported simulation timing");
        if (fps == camera_fps_ && speed == speed_) return;
        if (fps != camera_fps_) phase_ = 0;
        camera_fps_ = fps;
        speed_ = speed;
        reset_measurement(now);
    }

    void reset_measurement(Clock::time_point now = Clock::now()) {
        window_ = now;
        ticks_ = frames_ = 0;
        measured_ = limited_ = false;
    }

    bool frame_due() {
        // Phase accumulation gives exactly N frames per 50 logical ticks even
        // when N doesn't divide 50. Wall time never decides whether to render.
        phase_ += camera_fps_;
        if (phase_ < 50) return false;
        phase_ -= 50;
        return true;
    }

    Clock::time_point next_deadline(Clock::time_point previous, bool paused) const {
        const auto period = paused ? std::chrono::milliseconds(200)
                                   : std::chrono::nanoseconds(2'000'000'000LL / speed_);
        return std::max(previous + period, Clock::now());
    }

    void sample(bool camera, bool frame, Clock::time_point now = Clock::now()) {
        ++ticks_;
        if (frame) ++frames_;
        const auto seconds = std::chrono::duration<double>(now - window_).count();
        // Keep enough samples to avoid flicker at 25% speed / 5 frames per sim second.
        if (seconds < 1.5 || ticks_ < 20) return;
        fps_ = frames_ / seconds;
        factor_ = ticks_ / (50.0 * seconds);
        // Small threshold/hysteresis filters scheduling jitter. No time steps or
        // due frames are skipped to hit the requested speed.
        limited_ = factor_ < speed_ / 100.0 * (limited_ ? .95 : .90);
        measured_ = true;
        ticks_ = frames_ = 0;
        window_ = now;
        if (!camera) fps_ = 0;
    }

    int camera_fps() const { return camera_fps_; }
    int speed() const { return speed_; }
    double fps() const { return fps_; }
    double factor() const { return factor_; }
    bool measured() const { return measured_; }
    bool limited() const { return limited_; }
};
