/* Test-only writer. Serialize independently of Cyclone DDS-generated IDL. */

#include <fastdds/dds/domain/DomainParticipantFactory.hpp>
#include <fastdds/dds/domain/DomainParticipant.hpp>
#include <fastdds/dds/publisher/Publisher.hpp>
#include <fastdds/dds/publisher/DataWriter.hpp>
#include <fastdds/dds/topic/TypeSupport.hpp>
#include <fastdds/rtps/transport/UDPv4TransportDescriptor.h>
#include <fastrtps/utils/IPLocator.h>
#include <fastcdr/Cdr.h>
#include <fastcdr/FastBuffer.h>
#include <atomic>
#include <cstdint>
#include <iomanip>
#include <iostream>
#include <limits>
#include <thread>

using namespace eprosima::fastdds::dds;
using namespace eprosima::fastrtps::rtps;

class Type final : public TopicDataType {
public:
    explicit Type(bool low) : low_(low) {
        setName(low ? "booster_interface::msg::dds_::LowState_" : "booster_interface::msg::dds_::BatteryState_");
        m_typeSize = 1024;
        m_isGetKeyDefined = false;
        auto_fill_type_object(false);
        auto_fill_type_information(false);
    }
    bool serialize(void* sample, SerializedPayload_t* payload) override {
        using namespace eprosima::fastcdr;
        auto percent = *static_cast<unsigned*>(sample);
        FastBuffer buffer(reinterpret_cast<char*>(payload->data), payload->max_size);
        Cdr cdr(buffer, Cdr::LITTLE_ENDIANNESS, CdrVersion::XCDRv1);
        cdr.serialize_encapsulation();
        if (low_) {
            for (unsigned i = 0; i < 9; ++i) cdr << (i == 8 ? 9.8125f : 0.0f);
            cdr << uint32_t(0) << uint32_t(22);
            for (unsigned i = 0; i < 22; ++i) {
                cdr << uint8_t(i == 0 ? 3 : 0)
                    << (i == 0 ? (percent == 73 ? 0.25f : 0.5f) : 0.0f)
                    << (i == 0 ? -0.5f : 0.0f) << 0.0f
                    << (i == 0 ? 1.25f : 0.0f) << uint8_t(i == 0 ? 43 : 0)
                    << uint32_t(0) << uint32_t(0) << uint32_t(0);
            }
        } else {
            cdr << 48.0f << -2.0f << float(percent) << 47.5f;
        }
        payload->encapsulation = CDR_LE;
        payload->length = cdr.get_serialized_data_length();
        return true;
    }
    bool deserialize(SerializedPayload_t*, void*) override { return false; }
    std::function<uint32_t()> getSerializedSizeProvider(void*) override { return []{ return 1024; }; }
    void* createData() override { return new unsigned{}; }
    void deleteData(void* data) override { delete static_cast<unsigned*>(data); }
    bool getKey(void*, InstanceHandle_t*, bool) override { return false; }
private:
    bool low_;
};

int main(int argc, char** argv) {
    if (argc != 4 || std::string(argv[1]) != "127.0.0.1") return 2;
    auto domain = std::stoul(argv[2]);
    unsigned percent = std::stoul(argv[3]);

    DomainParticipantQos qos;
    qos.transport().use_builtin_transports = false;
    auto udp = std::make_shared<eprosima::fastdds::rtps::UDPv4TransportDescriptor>();
    udp->interfaceWhiteList.emplace_back("127.0.0.1");
    qos.transport().user_transports.push_back(udp);
    Locator_t peer;
    peer.kind = LOCATOR_KIND_UDPv4;
    eprosima::fastrtps::rtps::IPLocator::setIPv4(peer, "127.0.0.1");
    qos.wire_protocol().builtin.initialPeersList.push_back(peer);

    auto* factory = DomainParticipantFactory::get_instance();
    auto* p = factory->create_participant(domain, qos);
    if (!p) return 1;
    TypeSupport low(new Type(true));
    TypeSupport battery(new Type(false));
    low.register_type(p);
    battery.register_type(p);
    auto* publisher = p->create_publisher(PUBLISHER_QOS_DEFAULT);
    auto* low_writer = publisher->create_datawriter(p->create_topic("rt/low_state", low.get_type_name(), TOPIC_QOS_DEFAULT), DATAWRITER_QOS_DEFAULT);
    auto* battery_writer = publisher->create_datawriter(p->create_topic("rt/battery_state", battery.get_type_name(), TOPIC_QOS_DEFAULT), DATAWRITER_QOS_DEFAULT);
    if (!low_writer || !battery_writer) return 1;

    const auto& guid = p->get_instance_handle();
    for (unsigned i = 0; i < 16; ++i) std::cout << std::hex << std::setfill('0') << std::setw(2) << unsigned(guid.value[i]);
    std::cout << '\n' << std::flush;
    std::atomic<bool> stop{false};
    std::thread worker([&]{
        while (!stop) {
            low_writer->write(&percent);
            battery_writer->write(&percent);
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
        }
    });
    std::cin.ignore(std::numeric_limits<std::streamsize>::max());
    stop = true;
    worker.join();
    p->delete_contained_entities();
    factory->delete_participant(p);
}
